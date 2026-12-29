#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
source "$(dirname -- "${BASH_SOURCE[0]}")/lab-env.sh"

action=${1:?Usage: telemetry.sh logs <correlation-id> | metrics}
: "${START_TIME:?Set START_TIME (UTC, ISO 8601)}" "${AWS_REGION:?Set AWS_REGION}"
end_time=${END_TIME:-$(date -u +%FT%TZ)}
export AWS_PAGER=""
lab=shiphub-lab

if [[ $action == logs ]]; then
  correlation=${2:?Set the correlation ID from the journey}
  [[ $correlation =~ ^[A-Za-z0-9._:-]{1,128}$ ]] || exit 2
  query='fields @timestamp, service, correlationId, eventType, eventId, outcome, message
| filter correlationId = "'"$correlation"'"
| sort @timestamp asc
| limit 100'
  id=$(aws logs start-query --log-group-names "/ecs/$lab/api" "/ecs/$lab/tracking" "/ecs/$lab/carrier" \
    --start-time "$(date -u -d "$START_TIME" +%s)" --end-time "$(date -u -d "$end_time" +%s)" \
    --query-string "$query" --query queryId --output text)
  for attempt in {1..20}; do
    output=$(aws logs get-query-results --query-id "$id" --output json)
    case $(jq -r '.status' <<<"$output") in
      Complete)
        jq -e '[.results[] | map({key:.field,value:.value}) | from_entries | del(."@ptr")] |
          select(any(.[]; .service == "order-service")
            and any(.[]; .service == "carrier-mock" and .outcome == "webhook_delivered")
            and any(.[]; .service == "tracking-service" and .eventType == "carrier.tracking-received" and .outcome == "processed"))' <<<"$output"
        exit
        ;;
      Scheduled|Running) sleep 3 ;;
      *) jq '{status}' <<<"$output" >&2; exit 1 ;;
    esac
  done
  aws logs stop-query --query-id "$id"
  echo 'Logs Insights query did not finish before the deadline.' >&2
  exit 1
fi

[[ $action == metrics ]] || exit 2
account=$(aws sts get-caller-identity --query Account --output text)
state=${SHIPHUB_DEPLOY_STATE:-/tmp/$lab-$UID-$account-$AWS_REGION}
cluster=$(jq -er .Cluster "$state/foundation.json")
alb=$(jq -er '.LoadBalancer | split("loadbalancer/")[1]' "$state/foundation.json")
queue=$(jq -er '.TrackingQueueUrl | split("/")[-1]' "$state/events.json")
queries=$(jq -cn --arg cluster "$cluster" --arg alb "$alb" --arg queue "$queue" --arg lab "$lab" '
  def metric($id;$namespace;$name;$dimensions;$stat):
    {Id:$id,MetricStat:{Metric:{Namespace:$namespace,MetricName:$name,
      Dimensions:($dimensions | to_entries | map({Name:.key,Value:.value}))},Period:60,Stat:$stat}};
  [(["api","tracking","carrier"][] as $svc |
    (metric($svc+"_cpu";"AWS/ECS";"CPUUtilization";{ClusterName:$cluster,ServiceName:($lab+"-"+$svc)};"Average"),
     metric($svc+"_memory";"AWS/ECS";"MemoryUtilization";{ClusterName:$cluster,ServiceName:($lab+"-"+$svc)};"Average"))),
   metric("requests";"AWS/ApplicationELB";"RequestCount";{LoadBalancer:$alb};"Sum"),
   metric("target_latency";"AWS/ApplicationELB";"TargetResponseTime";{LoadBalancer:$alb};"p95"),
   metric("messages_sent";"AWS/SQS";"NumberOfMessagesSent";{QueueName:$queue};"Sum"),
   metric("messages_deleted";"AWS/SQS";"NumberOfMessagesDeleted";{QueueName:$queue};"Sum")]')
printf '%s' "$queries" | aws cloudwatch get-metric-data --metric-data-queries file:///dev/stdin \
  --start-time "$START_TIME" --end-time "$end_time" --scan-by TimestampAscending --output json |
  jq -e '.MetricDataResults | map({id:.Id,status:.StatusCode,timestamps:.Timestamps,values:.Values}) |
    select(length == 10 and all(.[]; .status == "Complete" and (.values | length > 0)))'
