#!/usr/bin/env bash
set -Eeuo pipefail

: "${AWS_REGION:?Set AWS_REGION}"
account=$(aws sts get-caller-identity --query Account --output text)
state=${SHIPHUB_DEPLOY_STATE:-${DAY41_STATE:-/tmp/shiphub-day41-$UID-$account-$AWS_REGION}}
export AWS_PAGER=""
minute=${1:?Pass the busiest UTC minute from the runner}
[[ $minute =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:00Z$ ]] || exit 2
timestamp=$(date -u -d "$minute" +%s)
end=$(date -u -d "@$((timestamp + 60))" +%FT%TZ)
cluster=$(jq -er .Cluster "$state/foundation.json")
database=$(jq -er .Database "$state/foundation.json")
queue=$(jq -er '.TrackingQueueUrl | split("/")[-1]' "$state/events.json")

jq -nc --arg cluster "$cluster" --arg database "$database" --arg queue "$queue" '
  def metric($id;$ns;$name;$dimensions;$stat): {Id:$id,MetricStat:{
    Metric:{Namespace:$ns,MetricName:$name,Dimensions:($dimensions|to_entries|map({Name:.key,Value:.value}))},
    Period:60,Stat:$stat}};
  def db($id;$name;$stat): metric($id;"AWS/RDS";$name;{DBInstanceIdentifier:$database};$stat);
  def sqs($id;$name;$stat): metric($id;"AWS/SQS";$name;{QueueName:$queue};$stat);
  [(["api","tracking","carrier"][] as $svc |
     {ClusterName:$cluster,ServiceName:("shiphub-day41-"+$svc)} as $dim |
     metric($svc+"_cpu_pct";"AWS/ECS";"CPUUtilization";$dim;"Maximum"),
     metric($svc+"_memory_pct";"AWS/ECS";"MemoryUtilization";$dim;"Maximum")),
   db("rds_cpu_pct";"CPUUtilization";"Maximum"),
   db("rds_freeable_bytes";"FreeableMemory";"Minimum"),
   db("rds_connections";"DatabaseConnections";"Maximum"),
   db("rds_disk_queue";"DiskQueueDepth";"Maximum"),
   db("rds_read_iops";"ReadIOPS";"Maximum"),
   db("rds_write_iops";"WriteIOPS";"Maximum"),
   sqs("queue_visible";"ApproximateNumberOfMessagesVisible";"Maximum"),
   sqs("queue_inflight";"ApproximateNumberOfMessagesNotVisible";"Maximum"),
   sqs("queue_oldest_seconds";"ApproximateAgeOfOldestMessage";"Maximum"),
   sqs("queue_sent";"NumberOfMessagesSent";"Sum"),
   sqs("queue_deleted";"NumberOfMessagesDeleted";"Sum")]' |
  aws cloudwatch get-metric-data --metric-data-queries file:///dev/stdin --start-time "$minute" --end-time "$end" --output json |
  jq --arg minute "$minute" '{minute:$minute, metrics:[.MetricDataResults[] |
    {id:.Id,status:.StatusCode,value:(.Values[0] // null)}]}'
