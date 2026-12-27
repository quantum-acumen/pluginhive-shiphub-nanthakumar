#!/usr/bin/env bash
set -Eeuo pipefail
awslocal sqs create-queue --queue-name shiphub-local-performance-events >/dev/null
awslocal sqs create-queue --queue-name shiphub-local-performance-dlq >/dev/null
awslocal s3api create-bucket --bucket shiphub-local-performance-documents >/dev/null
for kind in orders labels; do
  name="shiphub-local-bulk-$kind"
  url=$(awslocal sqs create-queue --queue-name "$name-dlq" --attributes MessageRetentionPeriod=1209600 --query QueueUrl --output text)
  arn=$(awslocal sqs get-queue-attributes --queue-url "$url" --attribute-names QueueArn --query 'Attributes.QueueArn' --output text)
  attrs=$(printf '{"VisibilityTimeout":"90","ReceiveMessageWaitTimeSeconds":"20","RedrivePolicy":"{\\"deadLetterTargetArn\\":\\"%s\\",\\"maxReceiveCount\\":5}"}' "$arn")
  awslocal sqs create-queue --queue-name "$name" --attributes "$attrs" >/dev/null
done
awslocal s3api create-bucket --bucket shiphub-local-bulk-uploads >/dev/null
