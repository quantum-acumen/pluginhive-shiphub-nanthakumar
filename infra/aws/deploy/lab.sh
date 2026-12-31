#!/usr/bin/env bash
# Parse the full script before starting any deployment work.
{
set -Eeuo pipefail
umask 077

usage='Usage: lab.sh snapshot | bootstrap | preflight | foundation | release | configure-mappls | enable-bulk | alarms | status | redis-check | probe | event | failure | rotate-admin-password [previous-version] | destroy'
action=${1:?$usage}
cd "$(git rev-parse --show-toplevel)"
deploy_dir=infra/aws/deploy
source "$deploy_dir/lab-env.sh"
lab=shiphub-lab
foundation_stack=shiphub-lab-foundation
events=shiphub-lab-events
runtime=shiphub-lab-runtime
services=shiphub-lab-services
bulk=shiphub-lab-bulk
observability=shiphub-lab-observability
prefix=/shiphub-lab/runtime
mappls_parameter="$prefix/api/mappls-world-api-key"
export AWS_PAGER=""
AWS_REGION=${AWS_REGION:-${AWS_DEFAULT_REGION:-}}
if [[ -z "$AWS_REGION" ]]; then
  AWS_REGION=$(aws configure get region) || AWS_REGION=
fi
if [[ -z "$AWS_REGION" ]]; then
  echo 'Set AWS_REGION or configure a default region for the selected AWS CLI profile.' >&2
  exit 1
fi
export AWS_REGION
account=$(aws sts get-caller-identity --query Account --output text)
state=${SHIPHUB_DEPLOY_STATE:-/tmp/$lab-$UID-$account-$AWS_REGION}
mkdir -p "$state"
chmod 700 "$state"
if [[ -f "$state/lab-profile" && $(<"$state/lab-profile") != standard ]]; then
  echo 'This state directory belongs to the previous lab. Use its original deployment scripts for cleanup.' >&2
  exit 1
fi
bucket="$lab-$account-$AWS_REGION"
hosting_mode=${HOSTING_MODE:-cloudfront}
MONGO_PARAMETER_NAME=${MONGO_PARAMETER_NAME:-/shiphub/lab/mongodb-uri}
target_names=("$lab-api" "$lab-tracking" "$lab-carrier")

deploy_stack() {
  local name=$1 template=$2
  shift 2
  local started=$SECONDS
  aws cloudformation deploy --stack-name "$name" --template-file "$template" \
    --no-fail-on-empty-changeset --capabilities CAPABILITY_IAM --tags Project="$lab" "$@" >/dev/null
  echo "Stack $name finished in $((SECONDS - started))s."
}

outputs() {
  aws cloudformation describe-stacks --stack-name "$1" --output json |
    jq -e '(.Stacks[0].Outputs // []) | map({key:.OutputKey,value:.OutputValue}) | from_entries'
}

out() { jq -er --arg k "$2" '.[$k]' "$state/$1.json"; }

owned_stack() {
  local result
  if ! result=$(aws cloudformation describe-stacks --stack-name "$1" --output json 2>&1); then
    if [[ $result == *'does not exist'* ]]; then return 1; fi
    printf '%s\n' "$result" >&2
    return 2
  fi
  if ! jq -e --arg tag "$lab" 'any(.Stacks[0].Tags[]?; .Key == "Project" and .Value == $tag)' <<<"$result" >/dev/null; then
    echo "Stack $1 already exists with different ownership tags." >&2
    return 2
  fi
  printf '%s\n' "$result"
}

require_owned_stack() { owned_stack "$1" >/dev/null; }

check_stack_name() {
  local rc=0
  require_owned_stack "$1" || rc=$?
  (( rc < 2 ))
}

get_parameter() { aws ssm get-parameter --name "$1" --with-decryption --query Parameter.Value --output text; }

put_parameter() (
  local name=$1 overwrite=${2:-true} input
  input=$(mktemp)
  trap 'rm -f "$input"' EXIT
  jq -Rs --arg name "$name" --argjson overwrite "$overwrite" '{Name:$name,Value:.,Type:"SecureString",Overwrite:$overwrite}' > "$input"
  aws ssm put-parameter --cli-input-json "file://$input" --query Version --output text
)

check_mappls() {
  local mode=${SHIPHUB_MAPPLS_ENABLED:-auto} type
  case $mode in
    0) return 0 ;;
    auto|1) ;;
    *) echo 'Set SHIPHUB_MAPPLS_ENABLED to auto, 0 or 1.' >&2; return 1 ;;
  esac
  if type=$(aws ssm get-parameter --name "$mappls_parameter" --query Parameter.Type --output text 2>&1); then
    [[ $type == SecureString ]] || { echo "$mappls_parameter must be a SecureString." >&2; return 1; }
    export SHIPHUB_MAPPLS_ENABLED=1
    echo 'Mappls SecureString will be injected into the API task.'
  elif [[ $mode == auto && $type == *ParameterNotFound* ]]; then
    export SHIPHUB_MAPPLS_ENABLED=0
    echo 'Mappls SecureString is missing. Address entry will be manual.'
  else
    echo "Could not read Mappls parameter metadata at $mappls_parameter." >&2
    return 1
  fi
}

configure_mappls() {
  require_owned_stack "$foundation_stack"
  local key=
  IFS= read -r key || [[ -n $key ]]
  [[ $key =~ ^mpk_[a-zA-Z0-9_-]+$ ]] ||
    { echo 'Provide a publishable Mappls World key on stdin.' >&2; return 1; }
  printf '%s' "$key" | put_parameter "$mappls_parameter" false >/dev/null
  echo "Created Mappls SecureString at $mappls_parameter."
}

check_auth_redis() {
  local name="$prefix/api/redis-url" parameter
  parameter=$(aws ssm get-parameter --name "$name" --with-decryption --output json) || {
    echo "Configure the Redis connection URL as a SecureString at $name." >&2
    return 1
  }
  if ! jq -e '.Parameter.Type == "SecureString"' <<<"$parameter" >/dev/null; then
    echo "Configure the Redis connection URL as a SecureString at $name." >&2
    return 1
  fi
  if ! jq -er '.Parameter.Value' <<<"$parameter" | node -e '
    const { readFileSync } = require("node:fs")
    try {
      const url = new URL(readFileSync(0, "utf8").trim())
      if (!["redis:", "rediss:"].includes(url.protocol) || !url.hostname) process.exit(1)
      const host = url.hostname.toLowerCase().replace(/\.$/, "")
      if (["localhost", "0.0.0.0", "[::]", "[::1]", "redis", "host.docker.internal"].includes(host) ||
          host.endsWith(".localhost") || host.startsWith("127.")) process.exit(2)
    } catch {
      process.exit(1)
    }
  '; then
    echo "Set $name to a Redis TCP URL reachable from the ECS VPC. Localhost and local Docker addresses cannot be used." >&2
    return 1
  fi
}

recover_failed_services_stack() {
  local stack stack_id stack_status rc=0
  stack=$(owned_stack "$services") || rc=$?
  if (( rc == 1 )); then return 0; fi
  (( rc == 0 )) || return "$rc"
  stack_status=$(jq -er '.Stacks[0].StackStatus' <<<"$stack")
  case "$stack_status" in
    DELETE_IN_PROGRESS|ROLLBACK_IN_PROGRESS|ROLLBACK_COMPLETE) ;;
    *) return 0 ;;
  esac
  stack_id=$(jq -er '.Stacks[0].StackId' <<<"$stack")
  if [[ $stack_status == DELETE_IN_PROGRESS ]]; then
    echo "Waiting for the existing deletion of $services to finish."
    aws cloudformation wait stack-delete-complete --stack-name "$stack_id"
    return
  fi
  if [[ $stack_status == ROLLBACK_IN_PROGRESS ]]; then
    echo "Waiting for rollback of $services to finish."
    aws cloudformation wait stack-rollback-complete --stack-name "$stack_id"
  fi
  if ! aws cloudformation list-stack-resources --stack-name "$stack_id" --output json | jq -e '
    .StackResourceSummaries | type == "array" and all(.[];
      .ResourceType == "AWS::ECS::Service" and .ResourceStatus == "DELETE_COMPLETE")' >/dev/null; then
    echo "Inspect $services before retrying. Its rolled-back resources could not be verified as deleted." >&2
    return 1
  fi
  echo "Removing the rolled-back $services stack record after verifying its resources are deleted."
  aws cloudformation delete-stack --stack-name "$stack_id"
  aws cloudformation wait stack-delete-complete --stack-name "$stack_id"
}

ensure_login_key() {
  local name="$prefix/api/login-private-key" result
  if result=$(aws ssm get-parameter --name "$name" --query Parameter.Type --output text 2>&1); then
    [[ $result == SecureString ]] || { echo 'The shared login key must be a SecureString.' >&2; return 1; }
  elif [[ $result == *ParameterNotFound* ]]; then
    if result=$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 2>/dev/null |
      put_parameter "$name" false 2>&1); then
      return 0
    fi
    if [[ $result == *ParameterAlreadyExists* ]]; then
      [[ $(aws ssm get-parameter --name "$name" --query Parameter.Type --output text) == SecureString ]]
    else
      echo 'Could not create the shared login key in Parameter Store.' >&2
      return 1
    fi
  else
    printf '%s\n' "$result" >&2
    return 1
  fi
}

ensure_random() {
  local name="$prefix/$1" result
  if result=$(aws ssm get-parameter --name "$name" --query Parameter.Version --output text 2>&1); then
    printf '%s\n' "$result"
  elif [[ $result == *ParameterNotFound* ]]; then
    openssl rand -hex 32 | tr -d '\n' | put_parameter "$name"
  else
    printf '%s\n' "$result" >&2
    return 1
  fi
}

check() {
  node "$deploy_dir/planning/plan.mjs" check
  node "$deploy_dir/planning/prepare.mjs" check
  BUDGET_EMAIL="${BUDGET_EMAIL:-$(git config user.email)}" bash "$deploy_dir/budget.sh" verify
}

bootstrap() {
  check
  local rc=0 started=$SECONDS
  require_owned_stack "$foundation_stack" || rc=$?
  if (( rc == 0 )); then
    echo "Stack $foundation_stack already exists in $AWS_REGION."
    return 0
  fi
  (( rc == 1 )) || return "$rc"
  aws cloudformation create-stack --stack-name "$foundation_stack" \
    --template-body "file://$deploy_dir/cloudformation/foundation.yml" \
    --parameters ParameterKey=EnableHosting,ParameterValue=false --tags Key=Project,Value="$lab" >/dev/null
  aws cloudformation wait stack-create-complete --stack-name "$foundation_stack"
  echo "Stack $foundation_stack created in $((SECONDS - started))s with empty ECR repositories and an ECS cluster."
}

check_release_inputs() {
  local rc=0
  IMAGE_SHA=${IMAGE_SHA:-$(git rev-parse HEAD)}
  export IMAGE_SHA
  if [[ ! ${ADMIN_EMAIL:-} =~ ^[^[:space:]@]+@[^[:space:]@]+$ ]]; then
    echo 'Export ADMIN_EMAIL with the email that should receive ShipHub admin access.' >&2
    rc=1
  fi
  if [[ ${IMAGE_SHA:-} =~ ^[a-f0-9]{40}$ && -f "$state/sources/$IMAGE_SHA.tar" ]]; then
    if [[ $(sha256sum "$state/sources/$IMAGE_SHA.tar" | cut -c1-40) != "$IMAGE_SHA" ]]; then
      echo 'The source snapshot does not match IMAGE_SHA. Create a new snapshot before retrying.' >&2
      rc=1
    fi
  elif [[ ! ${IMAGE_SHA:-} =~ ^[a-f0-9]{40}$ || $(git rev-parse HEAD) != "$IMAGE_SHA" ]]; then
    echo 'From the tested checkout, run: export IMAGE_SHA="$(git rev-parse HEAD)"' >&2
    rc=1
  elif [[ -n $(git status --porcelain -- Dockerfile .dockerignore package.json package-lock.json client server tracking-service carrier-mock observability) ]]; then
    echo 'Application image inputs have local changes. Commit and test them, or run this from the tested working tree:' >&2
    echo '  export IMAGE_SHA="$(bash infra/aws/deploy/lab.sh snapshot)"' >&2
    rc=1
  fi
  return "$rc"
}

cloudfront_prefix_list() {
  aws ec2 describe-managed-prefix-lists --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing \
    --query 'PrefixLists[0].PrefixListId' --output text
}

preflight() {
  local rc=0 setting stack
  local required=()
  case "$hosting_mode" in
    cloudfront) ;;
    alb) required+=(PUBLIC_HOSTNAME ACM_CERTIFICATE_ARN HOSTED_ZONE_ID) ;;
    *) echo 'Set HOSTING_MODE to cloudfront or alb.' >&2; return 1 ;;
  esac
  check_release_inputs || rc=1
  for setting in "${required[@]}"; do
    if [[ -z ${!setting:-} ]]; then
      echo "Export $setting before provisioning." >&2
      rc=1
    fi
  done
  (( rc == 0 )) || return "$rc"
  if [[ $MONGO_PARAMETER_NAME != /* || $MONGO_PARAMETER_NAME == "$prefix/"* ]]; then
    echo 'Use an absolute MongoDB SSM parameter name outside the lab namespace.' >&2
    return 1
  fi
  check
  if [[ $hosting_mode == alb ]]; then
    [[ $PUBLIC_HOSTNAME =~ ^[A-Za-z0-9][A-Za-z0-9.-]+[A-Za-z0-9]$ ]] ||
      { echo 'Set PUBLIC_HOSTNAME to a public DNS hostname.' >&2; return 1; }
    aws acm describe-certificate --certificate-arn "$ACM_CERTIFICATE_ARN" --output json |
      jq -e --arg domain "$PUBLIC_HOSTNAME" '
        .Certificate | .Status == "ISSUED" and any(.SubjectAlternativeNames[];
          . == $domain or . == ("*." + ($domain | split(".")[1:] | join("."))))' >/dev/null ||
      { echo 'Choose an issued ACM certificate in the deployment region that covers PUBLIC_HOSTNAME.' >&2; return 1; }
    aws route53 get-hosted-zone --id "$HOSTED_ZONE_ID" --output json |
      jq -e --arg domain "$PUBLIC_HOSTNAME." '.HostedZone | (.Config.PrivateZone | not)
        and (.Name == $domain or (.Name as $zone | $domain | endswith("." + $zone)))' >/dev/null ||
      { echo 'Choose a public Route 53 hosted zone that contains PUBLIC_HOSTNAME.' >&2; return 1; }
  else
    local prefix_list
    prefix_list=$(cloudfront_prefix_list)
    [[ $prefix_list =~ ^pl-[a-f0-9]+$ ]] ||
      { echo 'The AWS-managed CloudFront origin-facing prefix list is unavailable in this region.' >&2; return 1; }
  fi
  for stack in "$foundation_stack" "$events" "$runtime" "$services" "$bulk" "$observability"; do check_stack_name "$stack"; done
  [[ $(aws ssm get-parameter --name "$MONGO_PARAMETER_NAME" --query Parameter.Type --output text) == SecureString ]] ||
    { echo "Create a SecureString at $MONGO_PARAMETER_NAME in $AWS_REGION or set MONGO_PARAMETER_NAME to another path." >&2; return 1; }
  check_auth_redis
  check_mappls
  echo 'ShipHub deployment preflight passed.'
}

foundation() {
  preflight
  local mongo version database_endpoint pair name username database pass password
  mongo=$(get_parameter "$MONGO_PARAMETER_NAME")
  local tls_off='[?&](tls|ssl)=false([&]|$)|[?&](tlsinsecure|tlsallowinvalidcertificates|tlsallowinvalidhostnames)=true([&]|$)'
  [[ ! ${mongo,,} =~ $tls_off ]] &&
    [[ $mongo == mongodb+srv://* || ( $mongo == mongodb://* && $mongo =~ [\?\&](tls|ssl)=true([\&]|$) ) ]] ||
    { echo 'The MongoDB SecureString must use a TLS-enabled MongoDB URI.' >&2; return 1; }
  local -a hosting_parameters
  if [[ $hosting_mode == cloudfront ]]; then
    local prefix_list
    prefix_list=$(cloudfront_prefix_list)
    hosting_parameters=(CloudFrontOriginPrefixListId="$prefix_list")
  else
    hosting_parameters=(PublicHostname="$PUBLIC_HOSTNAME" CertificateArn="$ACM_CERTIFICATE_ARN" HostedZoneId="$HOSTED_ZONE_ID")
  fi
  version=$(ensure_random database/admin-password)
  deploy_stack "$foundation_stack" "$deploy_dir/cloudformation/foundation.yml" --parameter-overrides EnableHosting=true HostingMode="$hosting_mode" \
    DatabasePasswordVersion="$version" "${hosting_parameters[@]}"
  outputs "$foundation_stack" > "$state/foundation.json"
  local public_hostname
  public_hostname=$(out foundation PublicHostname)
  printf '%s\n' "$public_hostname" > "$state/hostname"
  echo "Public endpoint: https://$public_hostname"
  deploy_events
  deploy_runtime

  for name in api/jwt-secret api/admin-password api/user-admin-api-key shared/internal-event-secret \
    shared/carrier-mock-api-key shared/carrier-webhook-secret database/orders-password database/tracking-password; do
    ensure_random "$name" >/dev/null
  done
  database_endpoint=$(out foundation DatabaseEndpoint)
  for pair in 'migration/bootstrap-url labadmin postgres database/admin-password' \
    'api/database-url shiphub_orders shiphub_orders database/orders-password' \
    'migration/order-database-url shiphub_orders shiphub_orders database/orders-password' \
    'tracking/database-url shiphub_tracking shiphub_tracking database/tracking-password' \
    'migration/tracking-database-url shiphub_tracking shiphub_tracking database/tracking-password'; do
    read -r name username database pass <<<"$pair"
    password=$(get_parameter "$prefix/$pass")
    printf 'postgresql://%s:%s@%s:5432/%s?sslmode=verify-full&sslrootcert=/app/certs/rds-global-bundle.pem' \
      "$username" "$password" "$database_endpoint" "$database" | put_parameter "$prefix/$name" >/dev/null
  done
  for name in api/mongodb-uri migration/mongodb-uri; do
    printf '%s' "$mongo" | put_parameter "$prefix/$name" >/dev/null
  done
  local nat_ip
  nat_ip=$(out foundation NatAddress)
  printf 'NAT egress IP for the MongoDB allowlist: %s/32\n' "$nat_ip"
}

deploy_events() {
  local -a parameters=(DocumentsBucketName="$bucket")
  if [[ -n ${ALARM_EMAIL:-} ]]; then parameters+=(AlarmEmail="$ALARM_EMAIL"); fi
  deploy_stack "$events" infra/aws/tracking-events.yml --parameter-overrides "${parameters[@]}"
  outputs "$events" > "$state/events.json"
}

deploy_observability() {
  node "$deploy_dir/observability/dashboard.mjs" "$state" "$AWS_REGION"
  deploy_stack "$observability" "$state/dashboard-template.json"
}

alarms() {
  require_owned_stack "$foundation_stack" && require_owned_stack "$events" && require_owned_stack "$services" || return
  check_stack_name "$observability"
  status
  outputs "$foundation_stack" > "$state/foundation.json"
  deploy_events
  deploy_observability
}

rotate_admin_password() {
  local name="$prefix/api/admin-password" previous=${1:-} version cluster started=$SECONDS
  (( $# <= 1 )) && [[ -z $previous || $previous =~ ^[1-9][0-9]*$ ]] || return 2
  require_owned_stack "$foundation_stack" && require_owned_stack "$services" || return
  status
  cluster=$(outputs "$foundation_stack" | jq -er .Cluster)
  version=$(aws ssm get-parameter --name "$name" --query Parameter.Version --output text)
  [[ $version =~ ^[1-9][0-9]*$ ]] || return 1
  printf 'Previous admin password parameter version %s\n' "$version"
  if [[ -n $previous ]]; then
    version=$(get_parameter "$name:$previous" | tr -d '\n' | put_parameter "$name")
  else
    version=$(openssl rand -hex 32 | tr -d '\n' | put_parameter "$name")
  fi
  printf 'Wrote admin password parameter version %s\n' "$version"
  aws ecs update-service --cluster "$cluster" --service "$lab-api" --force-new-deployment >/dev/null
  status
  printf 'Admin password rotation and API readiness completed in %s seconds.\n' "$((SECONDS - started))"
}

deploy_runtime() {
  node "$deploy_dir/planning/prepare.mjs" runtime "$state/runtime-template.json"
  local api_role tracking_role
  api_role=$(out events ApiTaskRoleArn)
  tracking_role=$(out events TrackingServiceTaskRoleArn)
  deploy_stack "$runtime" "$state/runtime-template.json" --parameter-overrides \
    AppRepository="$(out foundation AppRepository)" CarrierRepository="$(out foundation CarrierRepository)" \
    ApiRoleName="${api_role##*/}" TrackingRoleName="${tracking_role##*/}"
  outputs "$runtime" > "$state/runtime.json"
}

deploy_bulk() {
  local registry=$1 api_role execution_role queue mongo_parameter
  api_role=$(out events ApiTaskRoleArn)
  execution_role=$(out runtime ApiExecutionRoleArn)
  queue=$(out events TrackingQueueUrl)
  mongo_parameter=${SHIPHUB_TASK_MONGO_PARAMETER:-$prefix/api/mongodb-uri}
  local ssm="arn:aws:ssm:$AWS_REGION:$account:parameter"
  deploy_stack "$bulk" "$deploy_dir/cloudformation/bulk-jobs.yml" --parameter-overrides \
    ResourcePrefix="$lab" ApiTaskRoleName="${api_role##*/}" \
    TrackingQueueArn="arn:aws:sqs:$AWS_REGION:$account:${queue##*/}" TrackingQueueName="${queue##*/}" \
    AlarmTopicArn="$(out events AlarmTopicArn)" WorkerImage="$registry/$(out foundation AppRepository):$IMAGE_SHA" \
    WorkerExecutionRoleArn="$execution_role" ClusterName="$(out foundation Cluster)" \
    PrivateSubnetIds="$(out foundation PrivateSubnets)" WorkerSecurityGroupId="$(out foundation ApiGroup)" \
    CarrierApiUrl="http://carrier.$lab.internal:4010" DatabaseUrlParameterArn="$ssm$prefix/api/database-url" \
    MongoUriParameterArn="$ssm$mongo_parameter" CarrierKeyParameterArn="$ssm$prefix/shared/carrier-mock-api-key" \
    RedisUrlParameterArn="$ssm$prefix/api/redis-url"
}

network() {
  local subnets security_group
  subnets=$(out foundation PrivateSubnets) || return
  security_group=$(out foundation "$1") || return
  jq -cn --arg ids "$subnets" --arg sg "$security_group" \
    '{awsvpcConfiguration:{subnets:($ids | split(",")),securityGroups:[$sg],assignPublicIp:"DISABLED"}}'
}

settings() {
  local bulk_outputs=$1 hostname migration_network
  hostname=$(cat "$state/hostname") || return
  migration_network=$(network MigrationGroup) || return
  jq -cs --arg account "$account" --arg region "$AWS_REGION" --arg prefix "$lab" \
    --arg origin "https://$hostname" --arg email "$ADMIN_EMAIL" --arg net "$migration_network" --argjson bulk "$bulk_outputs" '
    . as [$f,$e,$r] | ($prefix + ".internal") as $dns | {
      AWS_REGION:$region,AWS_ACCOUNT_ID:$account,APP_REPOSITORY:$f.AppRepository,CARRIER_REPOSITORY:$f.CarrierRepository,
      ECS_CLUSTER:$f.Cluster,API_SERVICE:($prefix + "-api"),TRACKING_SERVICE:($prefix + "-tracking"),
      CARRIER_SERVICE:($prefix + "-carrier"),MIGRATION_NETWORK_CONFIGURATION:$net,CLIENT_ORIGIN:$origin,ADMIN_EMAIL:$email,
      TRUST_PROXY_HOPS:(if $f.DistributionId then "2" else "1" end),
      CARRIER_API_URL:("http://carrier." + $dns + ":4010"),TRACKING_SERVICE_INTERNAL_URL:("http://tracking." + $dns + ":4008"),
      ORDER_SERVICE_INTERNAL_URL:("http://api." + $dns + ":4007"),
      SHIPHUB_WEBHOOK_URL:("http://api." + $dns + ":4000/api/v1/webhooks/carriers"),
      TRACKING_QUEUE_URL:$e.TrackingQueueUrl,TRACKING_DLQ_URL:$e.TrackingDlqUrl,
      TRACKING_DOCUMENTS_BUCKET:$e.TrackingDocumentsBucketName,OPENSEARCH_URL:"",
      API_EXECUTION_ROLE_ARN:$r.ApiExecutionRoleArn,API_TASK_ROLE_ARN:$e.ApiTaskRoleArn,
      TRACKING_EXECUTION_ROLE_ARN:$r.TrackingExecutionRoleArn,TRACKING_TASK_ROLE_ARN:$e.TrackingServiceTaskRoleArn,
      CARRIER_EXECUTION_ROLE_ARN:$r.CarrierExecutionRoleArn,CARRIER_TASK_ROLE_ARN:$r.CarrierTaskRoleArn,
      MIGRATION_EXECUTION_ROLE_ARN:$r.MigrationExecutionRoleArn,MIGRATION_TASK_ROLE_ARN:$r.MigrationTaskRoleArn
    } + (if $bulk == {} then {} else {
      BULK_UPLOAD_BUCKET:$bulk.UploadBucket, BULK_ORDER_QUEUE_URL:$bulk.BulkOrdersQueueUrl,
      BULK_LABEL_QUEUE_URL:$bulk.BulkLabelsQueueUrl
    } end)' "$state/foundation.json" "$state/events.json" "$state/runtime.json"
}

push_image() (
  local registry=$1 image=$2 config source_config context
  source_config=${DOCKER_CONFIG:-"$HOME/.docker"}
  [[ $source_config == /* ]] || source_config="$PWD/$source_config"
  context=$(docker context show)
  config=$(mktemp -d)
  trap 'rm -rf "$config"' EXIT
  if [[ -d "$source_config/contexts" ]]; then
    ln -s "$source_config/contexts" "$config/contexts"
  fi
  aws ecr get-authorization-token --query 'authorizationData[0].authorizationToken' --output text |
    jq -eR --arg registry "$registry" --arg context "$context" '
      select(length > 0 and . != "None") | {auths:{($registry):{auth:.}},currentContext:$context}
    ' > "$config/config.json"
  docker --config "$config" push "$image"
)

snapshot() (
  local archive source
  mkdir -p "$state/sources"
  archive=$(mktemp "$state/sources/build.XXXXXX")
  trap 'rm -f "$archive"' EXIT
  # Include pending additions and omit pending deletions from the working-tree snapshot.
  git ls-files -z --cached --others --exclude-standard -- Dockerfile .dockerignore package.json package-lock.json client server tracking-service carrier-mock observability \
    ':!**/.env*' ':!**/secrets/**' ':!**/*.pem' ':!**/*.key' |
    sort -zu |
    while IFS= read -r -d '' file; do
      if [[ -f $file || -L $file ]]; then printf '%s\0' "$file"; fi
    done |
    tar --null --no-recursion --mtime='@0' --owner=0 --group=0 --numeric-owner -cf "$archive" --files-from=-
  source=$(sha256sum "$archive" | cut -c1-40)
  mv "$archive" "$state/sources/$source.tar"
  printf '%s\n' "$source"
)

image_source() {
  if [[ -f "$state/sources/$IMAGE_SHA.tar" ]]; then
    cat "$state/sources/$IMAGE_SHA.tar"
  else
    git archive "$IMAGE_SHA"
  fi
}

publish_images() {
  local registry=$1 name repo image lookup
  for name in App Carrier; do
    repo=$(out foundation "${name}Repository")
    image="$registry/$repo:$IMAGE_SHA"
    if ! lookup=$(aws ecr describe-images --repository-name "$repo" --image-ids "imageTag=$IMAGE_SHA" 2>&1); then
      if [[ $lookup != *ImageNotFoundException* ]]; then printf '%s\n' "$lookup" >&2; return 1; fi
      if [[ $name == App ]]; then
        image_source | docker build --platform linux/amd64 --tag "$image" -
      else
        image_source | docker build --platform linux/amd64 --file carrier-mock/Dockerfile --tag "$image" -
      fi
      push_image "$registry" "$image"
    fi
    echo "$name image ready at commit $IMAGE_SHA."
  done
}

release_directory() {
  local stack_id generation mongo_binding=standard
  stack_id=$(aws cloudformation describe-stacks --stack-name "$foundation_stack" --query 'Stacks[0].StackId' --output text) || return
  generation=${stack_id##*/}
  [[ $generation =~ ^[a-f0-9-]{36}$ ]] || { echo 'Could not identify the live ShipHub foundation.' >&2; return 1; }
  # Bind cached task definitions and migration results to the actual foundation and MongoDB binding.
  if [[ -n ${SHIPHUB_TASK_MONGO_PARAMETER:-} ]]; then
    [[ $SHIPHUB_TASK_MONGO_PARAMETER =~ ^"$prefix"/isolated/[a-z0-9-]+$ ]] ||
      { echo 'SHIPHUB_TASK_MONGO_PARAMETER must name an isolated deployment SSM parameter.' >&2; return 1; }
    mongo_binding="isolated-${SHIPHUB_TASK_MONGO_PARAMETER##*/}"
  fi
  printf '%s/releases/%s/observability/%s/%s\n' "$state" "$generation" "$mongo_binding" "$IMAGE_SHA"
}

register_release_task() {
  local dir=$1 name=$2 status checksum
  checksum=$(sha256sum < "$dir/$name.json" | cut -d ' ' -f 1)
  if [[ -s "$dir/$name.arn" && -s "$dir/$name.sha256" && $(<"$dir/$name.sha256") == "$checksum" ]]; then
    if status=$(aws ecs describe-task-definition --task-definition "$(<"$dir/$name.arn")" \
      --query taskDefinition.status --output text 2>&1); then
      case "$status" in
        ACTIVE) return 0 ;;
        INACTIVE|DELETE_IN_PROGRESS) ;;
        *) echo "Unexpected ECS status for the cached $name task definition: $status" >&2; return 1 ;;
      esac
    elif [[ $status != *'Unable to describe task definition'* ]]; then
      printf '%s\n' "$status" >&2
      return 1
    fi
    echo "Registering a new $name revision because the cached task definition is unavailable."
  fi
  aws ecs register-task-definition --cli-input-json "file://$dir/$name.json" --query taskDefinition.taskDefinitionArn \
    --output text > "$dir/$name.arn.pending"
  mv "$dir/$name.arn.pending" "$dir/$name.arn"
  printf '%s\n' "$checksum" > "$dir/$name.sha256"
}

render_release_tasks() {
  local dir=$1 bulk_outputs=$2 deploy_settings
  deploy_settings=$(settings "$bulk_outputs") || return
  DEPLOY_SETTINGS="$deploy_settings" node "$deploy_dir/planning/plan.mjs" render "$dir"
  node "$deploy_dir/planning/prepare.mjs" tasks "$dir"
}

release() {
  check_release_inputs
  check_mappls
  if [[ ! -s "$state/foundation.json" || ! -s "$state/events.json" || ! -s "$state/runtime.json" || ! -s "$state/hostname" ]]; then
    echo 'Run the foundation phase successfully in this account and region before release.' >&2
    return 1
  fi
  check
  check_auth_redis
  require_owned_stack "$foundation_stack"
  check_stack_name "$runtime"
  if [[ -n ${SHIPHUB_TASK_MONGO_PARAMETER:-} ]]; then
    [[ $(aws ssm get-parameter --name "$SHIPHUB_TASK_MONGO_PARAMETER" --query Parameter.Type --output text) == SecureString ]] ||
      { echo 'The isolated MongoDB parameter must be a SecureString.' >&2; return 1; }
  fi
  ensure_login_key
  deploy_runtime

  local dir registry="$account.dkr.ecr.$AWS_REGION.amazonaws.com"
  local name cluster task_arn termination migration_token unauthorized attempt=1 started=$SECONDS
  local bulk_rc=0 bulk_outputs='{}'
  require_owned_stack "$bulk" || bulk_rc=$?
  (( bulk_rc < 2 )) || return "$bulk_rc"
  if (( bulk_rc == 0 )); then bulk_outputs=$(outputs "$bulk"); fi
  dir=$(release_directory)
  cluster=$(out foundation Cluster)
  mkdir -p "$dir"
  render_release_tasks "$dir" "$bulk_outputs"

  publish_images "$registry"
  echo "Images finished in $((SECONDS - started))s."
  for name in api tracking carrier migration; do
    register_release_task "$dir" "$name"
  done
  one_off redis-check

  if [[ ! -s "$dir/migration.passed" ]]; then
    started=$SECONDS
    while [[ -s "$dir/migration-$attempt.failed" ]]; do (( attempt += 1 )); done
    if [[ ! -s "$dir/migration-$attempt.arn" ]]; then
      migration_token=$(printf '%s:%s' "${dir#"$state"/}" "$attempt" | sha256sum | cut -d ' ' -f 1)
      aws ecs run-task --cluster "$cluster" --launch-type FARGATE --started-by "$IMAGE_SHA" --client-token "$migration_token" \
        --tags "key=Project,value=$lab" \
        --task-definition "$(cat "$dir/migration.arn")" --network-configuration "$(network MigrationGroup)" --count 1 --output json |
        jq -er 'select(.failures | length == 0) | .tasks[0].taskArn' > "$dir/migration-$attempt.arn.pending"
      mv "$dir/migration-$attempt.arn.pending" "$dir/migration-$attempt.arn"
    fi
    task_arn=$(cat "$dir/migration-$attempt.arn")
    aws ecs wait tasks-stopped --cluster "$cluster" --tasks "$task_arn"
    termination=$(aws ecs describe-tasks --cluster "$cluster" --tasks "$task_arn" --output json |
      jq -e '.tasks[0] | select(.lastStatus == "STOPPED") | {stopCode,stoppedReason,exitCode:.containers[0].exitCode}')
    sed "s/$account/[account-id]/g" <<<"$termination"
    if ! jq -e '.exitCode == 0' <<<"$termination" >/dev/null; then
      date -u +%FT%TZ > "$dir/migration-$attempt.failed"
      echo "Migration failed. Inspect /ecs/$lab/migration, stream ecs/migration/${task_arn##*/}." >&2
      if unauthorized=$(aws logs get-log-events --log-group-name "/ecs/$lab/migration" \
        --log-stream-name "ecs/migration/${task_arn##*/}" \
        --query "length(events[?message=='Migration failed (13).'])" --output text 2>/dev/null) &&
        [[ $unauthorized =~ ^[1-9][0-9]*$ ]]; then
        echo 'MongoDB rejected collection or index setup. Verify readWrite on the database named by MONGODB_URI.' >&2
      fi
      return 1
    fi
    date -u +%FT%TZ > "$dir/migration.passed"
    echo "Migration finished in $((SECONDS - started))s."
  else
    echo "Migration exit code 0 was recorded for this foundation and release at $(cat "$dir/migration.passed")."
  fi
  if [[ $action == enable-bulk ]] || (( bulk_rc == 0 )); then
    deploy_bulk "$registry"
    bulk_outputs=$(outputs "$bulk")
    render_release_tasks "$dir" "$bulk_outputs"
    register_release_task "$dir" api
  fi
  recover_failed_services_stack
  deploy_stack "$services" "$deploy_dir/cloudformation/services.yml" --parameter-overrides Cluster="$cluster" \
    Subnets="$(out foundation PrivateSubnets)" ApiGroup="$(out foundation ApiGroup)" WorkerGroup="$(out foundation WorkerGroup)" \
    CarrierGroup="$(out foundation CarrierGroup)" ApiDiscovery="$(out foundation ApiDiscovery)" \
    WorkerDiscovery="$(out foundation WorkerDiscovery)" CarrierDiscovery="$(out foundation CarrierDiscovery)" \
    ApiTargets="$(out foundation ApiTargets)" ApiTask="$(cat "$dir/api.arn")" \
    WorkerTask="$(cat "$dir/tracking.arn")" CarrierTask="$(cat "$dir/carrier.arn")"
  status
  deploy_observability
  for name in api tracking carrier; do
    aws ecs describe-services --cluster "$cluster" --services "$lab-$name" --output json |
      jq -e --arg expected "$(cat "$dir/$name.arn")" '.services[0].taskDefinition == $expected' >/dev/null
  done
}

status() {
  local cluster target origin path attempt response services_ready rc=0
  require_owned_stack "$foundation_stack" || rc=$?
  if (( rc == 1 )); then
    echo "ShipHub is not running in $AWS_REGION. The $foundation_stack CloudFormation stack does not exist." >&2
    return 1
  fi
  (( rc == 0 )) || return "$rc"
  local foundation_outputs
  foundation_outputs=$(outputs "$foundation_stack")
  if ! jq -e '.ApiTargets' <<<"$foundation_outputs" >/dev/null; then
    echo "Stack $foundation_stack exists with the initial ECS cluster and image repositories. Hosting and services are pending." >&2
    return 1
  fi
  require_owned_stack "$services" || rc=$?
  if (( rc == 1 )); then
    echo "The ShipHub foundation exists in $AWS_REGION. Run release to create the ECS services stack." >&2
    return 1
  fi
  (( rc == 0 )) || return "$rc"
  cluster=$(jq -er '.Cluster' <<<"$foundation_outputs")
  target=$(jq -er '.ApiTargets' <<<"$foundation_outputs")
  local public_hostname
  public_hostname=$(jq -r '.PublicHostname // empty' <<<"$foundation_outputs")
  if [[ -z $public_hostname ]]; then
    public_hostname=$(aws cloudformation describe-stacks --stack-name "$foundation_stack" \
      --query "Stacks[0].Parameters[?ParameterKey=='PublicHostname'].ParameterValue | [0]" --output text)
  fi
  origin="https://$public_hostname"
  aws ecs wait services-stable --cluster "$cluster" --services "${target_names[@]}"
  # The AWS waiter can return before the deployment rolloutState becomes COMPLETED.
  for attempt in {1..7}; do
    response=$(aws ecs describe-services --cluster "$cluster" --services "${target_names[@]}" --output json)
    if services_ready=$(jq -e '.services | select(length == 3 and all(.[];
      .desiredCount == 1 and .runningCount == 1 and .pendingCount == 0 and (.deployments | length) == 1
      and .deployments[0].rolloutState == "COMPLETED" and .deploymentConfiguration.deploymentCircuitBreaker.rollback
      and .deploymentConfiguration.deploymentCircuitBreaker.enable)) |
      map({serviceName,desiredCount,runningCount,pendingCount,rollout:.deployments[0].rolloutState})' <<<"$response"); then
      printf '%s\n' "$services_ready"
      break
    fi
    if (( attempt == 7 )); then
      echo 'ECS has not confirmed a completed rollout with one running task for each ShipHub service.' >&2
      return 1
    fi
    sleep 5
  done
  aws elbv2 wait target-in-service --target-group-arn "$target"
  aws elbv2 describe-target-health --target-group-arn "$target" --output json |
    jq -e '.TargetHealthDescriptions | select(length > 0 and all(.[]; .TargetHealth.State == "healthy")) |
      map({port:.Target.Port,health:.TargetHealth.State})'
  curl -fsS "$origin/health/ready" |
    jq -e 'select(.status == "ok" and .dependencies.postgres == "ok" and .dependencies.mongodb == "ok" and .dependencies.sqs == "ok" and .dependencies.redis == "ok")'
  for path in /internal/events/carrier /internal/events/shipment-status /internal/documents/verification/label /metrics /METRICS/; do
    local method=GET
    [[ $path != /internal/events/* ]] || method=POST
    response=$(curl --max-time 15 -sS -X "$method" -o /dev/null -w '%{http_code}' "$origin$path")
    if [[ $response != 404 ]]; then
      printf 'Public %s %s returned HTTP %s (expected 404)\n' "$method" "$path" "$response" >&2
      return 1
    fi
    printf 'Public %s %s returned HTTP 404\n' "$method" "$path"
  done
}

one_off() {
  local diagnostic=$1
  shift
  : "${IMAGE_SHA:?Set IMAGE_SHA to the deployed SHA}"
  [[ $IMAGE_SHA =~ ^[a-f0-9]{40}$ ]]
  local name=migration command expected=0 cluster arn started=$SECONDS termination dir
  require_owned_stack "$foundation_stack"
  dir=$(release_directory)
  cluster=$(out foundation Cluster)
  case "$diagnostic" in
    redis-check)
      name=api
      command=$(jq -cn --rawfile js "$deploy_dir/verification/redis-check.mjs" '["node","--input-type=module","-e",$js]')
      ;;
    event)
      [[ ${1:-} =~ ^[A-Za-z0-9._:-]{1,128}$ && ${2:-} =~ ^[A-Za-z0-9_-]{1,30}$ && ${3:-} =~ ^[A-Za-z0-9._-]{1,80}$ ]]
      [[ ${4:-PICKED_UP} =~ ^(PICKED_UP|IN_TRANSIT|OUT_FOR_DELIVERY|DELIVERED)$ ]]
      name=carrier
      command=$(jq -cn --rawfile js "$deploy_dir/verification/submit-event.mjs" --args \
        '["node","--input-type=module","-e",$js,"--"] + $ARGS.positional' "$@")
      ;;
    probe)
      command=$(jq -cn --rawfile js "$deploy_dir/verification/probe.mjs" '["node","--input-type=module","-e",$js]')
      ;;
    failure)
      expected=1
      command=$(jq -cn --arg js '
        import { databaseAddress } from "./server/db/databaseAddress.js"
        const url = new URL(process.env.DATABASE_URL)
        url.searchParams.set("sslmode", "disable")
        try { databaseAddress({ ...process.env, DATABASE_URL: url.href }, "DATABASE_URL") }
        catch (error) { console.error(error.message); process.exitCode = 1 }
      ' '["node","--input-type=module","-e",$js]')
      ;;
  esac
  if [[ ! -s "$dir/$name.arn" ]]; then
    echo 'Run release for this foundation and MongoDB binding before starting a diagnostic task.' >&2
    return 1
  fi
  arn=$(aws ecs run-task --cluster "$cluster" --launch-type FARGATE --task-definition "$(cat "$dir/$name.arn")" \
    --tags "key=Project,value=$lab" \
    --network-configuration "$(network ApiGroup)" --count 1 --output json \
    --overrides "$(jq -cn --arg name "$name" --argjson command "$command" '{containerOverrides:[{name:$name,command:$command}]}')" |
    jq -er 'select(.failures | length == 0) | .tasks[0].taskArn')
  aws ecs wait tasks-stopped --cluster "$cluster" --tasks "$arn"
  termination=$(aws ecs describe-tasks --cluster "$cluster" --tasks "$arn" --output json |
    jq -e --arg name "$name" '.tasks[0] | select(.lastStatus == "STOPPED") | {stopCode,stoppedReason,exitCode:(.containers[] | select(.name == $name) | .exitCode)}')
  sed "s/$account/[account-id]/g" <<<"$termination"
  local logs
  for attempt in {1..12}; do
    if logs=$(aws logs get-log-events --log-group-name "/ecs/$lab/$name" --log-stream-name "ecs/$name/${arn##*/}" --output json 2>/dev/null) &&
      jq -e '.events | length > 0' <<<"$logs" >/dev/null; then
      jq -r '.events[].message' <<<"$logs" | sed "s/$account/[account-id]/g"
      echo "$diagnostic finished in $((SECONDS - started))s."
      jq -e --argjson expected "$expected" '.exitCode == $expected' <<<"$termination" >/dev/null
      return
    fi
    sleep 5
  done
  echo 'CloudWatch log stream did not deliver evidence before the deadline.' >&2
  return 1
}

delete_stack() {
  local rc=0 started=$SECONDS
  require_owned_stack "$1" || rc=$?
  if (( rc == 1 )); then return 0; fi
  (( rc == 0 )) || return "$rc"
  aws cloudformation delete-stack --stack-name "$1"
  aws cloudformation wait stack-delete-complete --stack-name "$1"
  echo "Stack $1 deleted in $((SECONDS - started))s."
}

destroy() {
  local rc=0 cluster task_arn name result count stack snapshot
  local -a tasks=()
  echo "ShipHub teardown started at $(date -u +%FT%TZ) in $AWS_REGION."
  for stack in "$foundation_stack" "$events" "$runtime" "$services" "$bulk" "$observability"; do check_stack_name "$stack"; done
  require_owned_stack "$foundation_stack" || rc=$?
  (( rc < 2 )) || return "$rc"
  if (( rc == 0 )); then
    snapshot=$(outputs "$foundation_stack")
    # Preserve the last complete inventory if a partial teardown has cleared the stack outputs.
    if jq -e '.LoadBalancer and .Database and .NatGateway and .NatAddress' <<<"$snapshot" >/dev/null; then
      printf '%s\n' "$snapshot" > "$state/cleanup.json"
    fi
  fi
  delete_stack "$observability"
  delete_stack "$services"
  local bulk_rc=0 bulk_bucket
  require_owned_stack "$bulk" || bulk_rc=$?
  (( bulk_rc < 2 )) || return "$bulk_rc"
  if (( bulk_rc == 0 )); then
    if bulk_bucket=$(outputs "$bulk" | jq -er '.UploadBucket'); then
      aws s3 rm "s3://$bulk_bucket/" --recursive --only-show-errors
    fi
    delete_stack "$bulk"
  fi
  if (( rc == 0 )) && cluster=$(jq -er '.Cluster' <<<"$snapshot"); then
    if result=$(aws ecs list-tasks --cluster "$cluster" --output json 2>&1); then
      mapfile -t tasks < <(jq -r '.taskArns[]' <<<"$result")
      for task_arn in "${tasks[@]}"; do
        aws ecs stop-task --cluster "$cluster" --task "$task_arn" >/dev/null
      done
      if (( ${#tasks[@]} )); then aws ecs wait tasks-stopped --cluster "$cluster" --tasks "${tasks[@]}"; fi
      aws ecs list-tasks --cluster "$cluster" --output json | jq -e '.taskArns | length == 0' >/dev/null
      aws ecs list-services --cluster "$cluster" --output json | jq -e '.serviceArns | length == 0' >/dev/null
      echo 'Verified zero ECS tasks and services before deleting the cluster.'
    elif [[ $result == *ClusterNotFoundException* ]]; then
      echo 'The ECS cluster was already absent.'
    else
      printf '%s\n' "$result" >&2
      return 1
    fi
  fi
  for name in api tracking carrier migration; do
    result=$(aws ecs list-task-definitions --family-prefix "$lab-$name" --status ACTIVE --output json)
    while read -r task_arn; do
      aws ecs deregister-task-definition --task-definition "$task_arn" >/dev/null
    done < <(jq -r --arg family "$lab-$name" '.taskDefinitionArns[] | select(contains("/" + $family + ":"))' <<<"$result")
  done
  rc=0
  require_owned_stack "$events" || rc=$?
  (( rc < 2 )) || return "$rc"
  if (( rc == 0 )); then
    result=$(outputs "$events")
    if bucket=$(jq -er '.TrackingDocumentsBucketName' <<<"$result"); then
      while :; do
        result=$(aws s3api list-object-versions --bucket "$bucket" --max-keys 1000 --no-paginate --output json |
          jq -c '{Objects: [((.Versions // []) + (.DeleteMarkers // []))[] | {Key,VersionId}],Quiet:false}')
        count=$(jq '.Objects | length' <<<"$result")
        (( count )) || break
        printf '%s' "$result" | aws s3api delete-objects --bucket "$bucket" --delete file:///dev/stdin --output json |
          jq -e --argjson expected "$count" '((.Errors // []) | length == 0)
            and ((.Deleted // []) | length == $expected)' >/dev/null || {
          echo 'S3 did not confirm deletion of every listed object version.' >&2
          return 1
        }
      done
    fi
  fi
  delete_stack "$runtime"
  delete_stack "$events"
  delete_stack "$foundation_stack"
  result=$(aws ssm describe-parameters --parameter-filters "Key=Path,Option=Recursive,Values=$prefix" --output json)
  while read -r name; do
    aws ssm delete-parameter --name "$name"
  done < <(jq -r '.Parameters[].Name' <<<"$result")
  aws ssm describe-parameters --parameter-filters "Key=Path,Option=Recursive,Values=$prefix" --output json |
    jq -e '(.Parameters // []) | length == 0'
  if [[ -s "$state/cleanup.json" ]] && jq -e '.DistributionId' "$state/cleanup.json" >/dev/null; then
    assert_gone 'CloudFront distribution' 'NoSuchDistribution' aws cloudfront get-distribution --id "$(out cleanup DistributionId)"
  fi
  if [[ -s "$state/cleanup.json" ]] && jq -e '.LoadBalancer and .Database and .NatAddress and .NatGateway' "$state/cleanup.json" >/dev/null; then
    assert_gone 'ALB' 'LoadBalancerNotFound' aws elbv2 describe-load-balancers --load-balancer-arns "$(out cleanup LoadBalancer)"
    assert_gone 'RDS instance' 'DBInstanceNotFound' aws rds describe-db-instances --db-instance-identifier "$(out cleanup Database)"
    if jq -e '.NatAllocationId' "$state/cleanup.json" >/dev/null; then
      assert_gone 'NAT public IPv4 allocation' 'InvalidAllocationID.NotFound' aws ec2 describe-addresses --allocation-ids "$(out cleanup NatAllocationId)"
    else
      aws ec2 describe-addresses --filters "Name=public-ip,Values=$(out cleanup NatAddress)" --output json |
        jq -e '.Addresses | length == 0' >/dev/null
    fi
    aws ec2 describe-nat-gateways --filter "Name=nat-gateway-id,Values=$(out cleanup NatGateway)" --output json |
      jq -e '.NatGateways | all(.[]; .State == "deleted")'
    echo 'Verified NAT gateway deleted and the ALB, RDS instance, and NAT address absent.'
  else
    echo 'No saved hosting resource IDs were available for exact ALB, RDS, NAT, and IPv4 verification.'
  fi
  echo "ShipHub teardown checks finished at $(date -u +%FT%TZ) in $AWS_REGION."
}

assert_gone() {
  local description=$1 expected=$2 result
  shift 2
  if result=$("$@" 2>&1) || [[ $result != *"$expected"* ]]; then
    echo "Could not confirm deletion of $description." >&2
    return 1
  fi
  echo "$description absent ($expected)."
}

case "$action" in
  snapshot) snapshot ;;
  bootstrap) bootstrap ;;
  preflight) preflight ;;
  foundation) foundation ;;
  release|enable-bulk) release ;;
  configure-mappls) configure_mappls ;;
  alarms) alarms ;;
  rotate-admin-password) rotate_admin_password "${@:2}" ;;
  status) status ;;
  redis-check) check_release_inputs; check_auth_redis; one_off redis-check ;;
  probe|event|failure) one_off "$action" "${@:2}" ;;
  destroy) destroy ;;
  *) echo "$usage" >&2; exit 2 ;;
esac
exit
}
