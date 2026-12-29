#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

cd "$(git rev-parse --show-toplevel)"
source infra/aws/deploy/lab-env.sh
: "${AWS_REGION:?Set AWS_REGION}"
export AWS_PAGER=""
directory=infra/aws/deploy/load
lab=shiphub-lab
account=$(aws sts get-caller-identity --query Account --output text)
state=${SHIPHUB_DEPLOY_STATE:-/tmp/$lab-$UID-$account-$AWS_REGION}
foundation="$state/foundation.json"
[[ -s "$foundation" ]] || { echo 'Set SHIPHUB_DEPLOY_STATE to the saved deployment state, then pass deployment verification.' >&2; exit 1; }
cluster=$(jq -er .Cluster "$foundation")
repository=$(jq -er .AppRepository "$foundation")
registry="$account.dkr.ecr.$AWS_REGION.amazonaws.com"
tag="performance-k6-$(find "$directory" -maxdepth 1 \( -name '*.mjs' -o -name 'Dockerfile' \) -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -c1-24)"
image="$registry/$repository:$tag"

action=${1:?Usage: fargate.sh publish | run <rates|webhook> <profile> <run-id>}
if [[ $action == publish ]]; then
  if ! aws ecr describe-images --repository-name "$repository" --image-ids "imageTag=$tag" >/dev/null 2>&1; then
    docker build --platform linux/amd64 --tag "$image" "$directory" 2>&1 | sed "s/$account/[account-id]/g"
    docker_config=$(mktemp -d)
    trap 'rm -rf "$docker_config"' EXIT
    source_config=${DOCKER_CONFIG:-"$HOME/.docker"}
    if [[ -d "$source_config/contexts" ]]; then ln -s "$(realpath "$source_config/contexts")" "$docker_config/contexts"; fi
    aws ecr get-authorization-token --query 'authorizationData[0].authorizationToken' --output text |
      jq -eR --arg registry "$registry" --arg context "$(docker context show)" '
        select(length > 0 and . != "None") | {auths:{($registry):{auth:.}},currentContext:$context}
      ' > "$docker_config/config.json"
    docker --config "$docker_config" push "$image" 2>&1 | sed "s/$account/[account-id]/g"
  fi
  echo "Published runner $tag."
  exit
fi
[[ $action == run ]] || exit 2

workload=${2:?Pass rates or webhook}
profile=${3:?Pass smoke, load, stress or spike}
run=${4:?Pass a unique run ID}
[[ $workload =~ ^(rates|webhook)$ && $profile =~ ^(smoke|load|stress|spike)$ && $run =~ ^[A-Za-z0-9_-]{1,60}$ ]] || exit 2
api_revision=$(aws ecs describe-services --cluster "$cluster" --services "$lab-api" \
  --query 'services[0].taskDefinition' --output text)
definition=$(mktemp)
task=''
revision=''
cleanup() {
  if [[ -n $task ]]; then
    aws ecs stop-task --cluster "$cluster" --task "$task" >/dev/null 2>&1 || true
  fi
  if [[ -n $revision ]]; then
    aws ecs deregister-task-definition --task-definition "$revision" >/dev/null
  fi
  rm -f "$definition"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
aws ecs describe-task-definition --task-definition "$api_revision" --output json |
  jq -e --arg origin "http://api.$lab.internal:4000" --arg image "$image" --arg workload "$workload" '
  .taskDefinition |
  (.containerDefinitions[] | select(.name == "api")) as $api |
  {family:"shiphub-lab-performance-k6", networkMode, requiresCompatibilities, runtimePlatform, executionRoleArn,
    cpu:"512", memory:"1024", containerDefinitions:[{
      name:"api", image:$image, essential:true,
      environment:[{name:"SHIPHUB_LOAD_ORIGIN", value:$origin}],
      secrets:[$api.secrets[] | select(.name=="USER_ADMIN_API_KEY" or ($workload=="webhook" and .name=="CARRIER_WEBHOOK_SECRET"))],
      logConfiguration:$api.logConfiguration
    }]} | select(.containerDefinitions[0].secrets | length == (if $workload=="webhook" then 2 else 1 end))
  ' > "$definition"
revision=$(aws ecs register-task-definition --cli-input-json "file://$definition" --query 'taskDefinition.taskDefinitionArn' --output text)
network=$(jq -ec '{
  awsvpcConfiguration:{
    subnets:[(.PrivateSubnets | split(",")[0])],
    securityGroups:[.CarrierGroup],assignPublicIp:"DISABLED"
  }} | select(all(.awsvpcConfiguration.subnets[]; type=="string") and (.awsvpcConfiguration.securityGroups[0]|type=="string"))' "$foundation")
overrides=$(jq -nc --arg workload "$workload" --arg profile "$profile" --arg run "$run" \
  '{containerOverrides:[{name:"api",command:[$workload,$profile,$run]}]}')
task=$(aws ecs run-task --cluster "$cluster" --launch-type FARGATE --task-definition "$revision" \
  --network-configuration "$network" --overrides "$overrides" --tags "key=Project,value=$lab" --output json |
  jq -er 'select(.failures | length==0) | .tasks[0].taskArn')
echo "Started $workload $profile in $AWS_REGION as $run."
termination=''
for attempt in {1..90}; do
  termination=$(aws ecs describe-tasks --cluster "$cluster" --tasks "$task" --output json |
    jq -c '.tasks[0] | select(.lastStatus == "STOPPED") | {stopCode,stoppedReason,exitCode:.containers[0].exitCode}')
  if [[ -n $termination ]]; then break; fi
  sleep 12
done
[[ -n $termination ]] || { echo 'The runner did not stop before the deadline.' >&2; exit 1; }
sed "s/$account/[account-id]/g" <<< "$termination"
exit_code=$(jq -er '.exitCode' <<< "$termination")
task_stream="ecs/api/${task##*/}"
task=''
for attempt in {1..10}; do
  if logs=$(aws logs get-log-events --log-group-name "/ecs/$lab/api" --log-stream-name "$task_stream" --start-from-head \
      --query 'events[].message' --output json 2>/dev/null) && jq -e 'length > 0' <<< "$logs" >/dev/null; then
    if [[ $exit_code != 0 && $exit_code != 99 ]] || jq -e --arg run "$run" \
        'any(.[] | fromjson?; .run == $run and has("busiestUtcMinute"))' <<< "$logs" >/dev/null; then
      jq -r '.[]' <<< "$logs" | sed "s/$account/[account-id]/g"
      exit "$exit_code"
    fi
  fi
  sleep 3
done
echo 'CloudWatch did not publish the runner output before the deadline.' >&2
if [[ $exit_code == 0 ]]; then exit 1; fi
exit "$exit_code"
