#!/usr/bin/env bash
set -Eeuo pipefail
awslocal sqs create-queue --queue-name shiphub-day43-events >/dev/null
awslocal sqs create-queue --queue-name shiphub-day43-dlq >/dev/null
awslocal s3api create-bucket --bucket shiphub-day43-documents >/dev/null
