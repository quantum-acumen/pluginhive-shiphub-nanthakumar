#!/usr/bin/env bash
set -Eeuo pipefail

task_directory=${1:?Task definition directory is required}
settings() { jq -er --arg key "$1" '.[$key]' <<<"$DEPLOY_SETTINGS"; }
export AWS_REGION=$(settings AWS_REGION)
account=$(settings AWS_ACCOUNT_ID)
cluster=$(settings ECS_CLUSTER)
registry="$account.dkr.ecr.$AWS_REGION.amazonaws.com"
configuration=$(settings MIGRATION_NETWORK_CONFIGURATION)
declare -A services=( [api]="$(settings API_SERVICE)" [tracking]="$(settings TRACKING_SERVICE)" [carrier]="$(settings CARRIER_SERVICE)" )
declare -A previous desired targets
changed=()

aws_service() {
  aws ecs describe-services --cluster "$cluster" --services "${services[$1]}" --output json
}

wait_for_release() {
  local name=$1 expected=$2 count=$3
  aws ecs wait services-stable --cluster "$cluster" --services "${services[$name]}"
  aws_service "$name" | jq -e --arg expected "$expected" --argjson count "$count" '
    .services[0] as $service |
    $service.taskDefinition == $expected and $service.runningCount == $count and
    $service.pendingCount == 0 and $service.deployments[0].rolloutState == "COMPLETED"
  ' > /dev/null
}

# Fetch the previous revisions before any change. A first deployment may start at desiredCount 0.
for name in carrier api tracking; do
  old=$(aws_service "$name")
  previous[$name]=$(jq -er '.services[0] | select(.status == "ACTIVE" and .deploymentController.type == "ECS") | .taskDefinition' <<<"$old")
  desired[$name]=$(jq -er '.services[0].desiredCount' <<<"$old")
  targets[$name]=$(( desired[$name] == 0 ? 1 : desired[$name] ))
done

aws ecr get-login-password | docker login --username AWS --password-stdin "$registry"

publish() {
  local repo=$1 dockerfile=$2 context=$3 image="$registry/$1:$IMAGE_SHA" result
  if result=$(aws ecr describe-images --repository-name "$repo" --image-ids "imageTag=$IMAGE_SHA" 2>&1); then
    echo "Reusing existing image $image"
    return
  fi
  if [[ $result != *ImageNotFoundException* ]]; then
    printf '%s\n' "$result" >&2
    return 1
  fi
  docker build --platform linux/amd64 --file "$dockerfile" --tag "$image" "$context"
  docker push "$image"
}

publish "$(settings APP_REPOSITORY)" Dockerfile .
publish "$(settings CARRIER_REPOSITORY)" carrier-mock/Dockerfile carrier-mock

declare -A revisions
for name in api tracking carrier migration; do
  revisions[$name]=$(aws ecs register-task-definition --cli-input-json "file://$task_directory/$name.json"     --query taskDefinition.taskDefinitionArn --output text)
done

migration=$(aws ecs run-task --cluster "$cluster" --launch-type FARGATE   --task-definition "${revisions[migration]}" --network-configuration "$configuration" --count 1 --output json)
migration_arn=$(jq -er 'select(.failures | length == 0) | .tasks[0].taskArn' <<<"$migration")
if ! aws ecs wait tasks-stopped --cluster "$cluster" --tasks "$migration_arn"; then
  aws ecs stop-task --cluster "$cluster" --task "$migration_arn" --reason 'Migration exceeded the deployment wait limit' >/dev/null || true
  exit 1
fi
aws ecs describe-tasks --cluster "$cluster" --tasks "$migration_arn"   --query 'tasks[0].containers[?name==`migration`].exitCode | [0]' --output text | grep -qx '0'

rollback() {
  local rc=$1 failed=0 name index
  trap - ERR
  set +e
  for (( index=${#changed[@]}-1; index>=0; index-- )); do
    name=${changed[$index]}
    echo "Restoring ${services[$name]} to ${previous[$name]} (desired count ${desired[$name]})."
    aws ecs update-service --cluster "$cluster" --service "${services[$name]}"       --task-definition "${previous[$name]}" --desired-count "${desired[$name]}" >/dev/null ||
      failed=1
    wait_for_release "$name" "${previous[$name]}" "${desired[$name]}" || failed=1
  done
  if (( failed )); then echo 'Rollback needs operator attention. Inspect the ECS deployment events.' >&2; fi
  exit "$rc"
}
trap 'rollback $?' ERR
trap 'rollback 130' INT
trap 'rollback 143' TERM

for name in carrier api tracking; do
  changed+=("$name")
  aws ecs update-service --cluster "$cluster" --service "${services[$name]}"     --task-definition "${revisions[$name]}" --desired-count "${targets[$name]}"     --deployment-configuration 'deploymentCircuitBreaker={enable=true,rollback=true},maximumPercent=200,minimumHealthyPercent=100'     >/dev/null
  wait_for_release "$name" "${revisions[$name]}" "${targets[$name]}"
done
echo "ShipHub is stable on $IMAGE_SHA."
