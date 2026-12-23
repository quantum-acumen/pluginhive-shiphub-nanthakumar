#!/usr/bin/env bash
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export AWS_FIXTURES="$work"
mkdir "$work/bin"
cat > "$work/bin/docker" <<'SH'
#!/usr/bin/env bash
[[ $1 != login ]] || cat >/dev/null
SH
cat > "$work/bin/aws" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
arg() {
  local flag=$1
  shift
  while [[ $1 != "$flag" ]]; do shift; done
  printf '%s' "$2"
}
product=$1 operation=$2
shift 2
case "$product $operation" in
  'ecr get-login-password') echo fixture ;;
  'ecr describe-images') echo '{}' ;;
  'ecs register-task-definition')
    definition=$(arg --cli-input-json "$@")
    family=$(jq -r .family "${definition#file://}")
    echo "$family:2" ;;
  'ecs run-task')
    echo migration >> "$AWS_FIXTURES/events"
    echo '{"tasks":[{"taskArn":"migration:task"}],"failures":[]}' ;;
  'ecs describe-tasks') echo "${MIGRATION_EXIT:-0}" ;;
  'ecs wait') ;;
  'ecs describe-services')
    service=$(arg --services "$@")
    revision=$(cat "$AWS_FIXTURES/$service" 2>/dev/null || echo "shiphub-$service:1")
    jq -nc --arg revision "$revision" '{services:[{status:"ACTIVE",deploymentController:{type:"ECS"},
      taskDefinition:$revision,runningCount:1,desiredCount:1,pendingCount:0,deployments:[{rolloutState:"COMPLETED"}]}]}' ;;
  'ecs update-service')
    service=$(arg --service "$@")
    revision=$(arg --task-definition "$@")
    echo "$service $revision" >> "$AWS_FIXTURES/events"
    if [[ $service == "${FAIL_SERVICE:-}" && $revision == *:2 ]]; then
      # Model ECS automatically reverting this rollout to the good revision.
      echo "shiphub-$service:1" > "$AWS_FIXTURES/$service"
    else
      echo "$revision" > "$AWS_FIXTURES/$service"
    fi ;;
  *) echo "Unexpected fixture request: $product $operation" >&2; exit 1 ;;
esac
SH
chmod +x "$work/bin/"*
export PATH="$work/bin:$PATH"
export IMAGE_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
export DEPLOY_SETTINGS='{"AWS_REGION":"us-east-1","AWS_ACCOUNT_ID":"123456789012","ECS_CLUSTER":"fixture","API_SERVICE":"api","CARRIER_SERVICE":"carrier","TRACKING_SERVICE":"tracking","MIGRATION_NETWORK_CONFIGURATION":"{}","APP_REPOSITORY":"fixture-app","CARRIER_REPOSITORY":"fixture-carrier"}'
here=$(cd "$(dirname "$0")" && pwd)
run() { bash "$here/../deploy.sh" "$here/../task-definitions" > "$work/run.log" 2>&1; }
run || { cat "$work/run.log"; exit 1; }
diff -u <(printf '%s\n' migration 'carrier shiphub-carrier:2' 'api shiphub-api:2' 'tracking shiphub-tracking:2') "$work/events"

rm "$work/api" "$work/tracking" "$work/carrier" "$work/events"
if MIGRATION_EXIT=1 run; then echo 'Expected a migration failure'; exit 1; fi
diff -u <(echo migration) "$work/events"

rm "$work/events"
if FAIL_SERVICE=tracking run; then echo 'Expected a rollout failure'; exit 1; fi
diff -u <(printf '%s\n' migration 'carrier shiphub-carrier:2' 'api shiphub-api:2' 'tracking shiphub-tracking:2' \
  'tracking shiphub-tracking:1' 'api shiphub-api:1' 'carrier shiphub-carrier:1') "$work/events"
echo 'Mock deployment passed: migration gates rollout, and a failed revision restores previous services in reverse order.'
