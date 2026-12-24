#!/usr/bin/env bash
set -Eeuo pipefail
awslocal sqs create-queue --queue-name shiphub-local-performance-events >/dev/null
awslocal sqs create-queue --queue-name shiphub-local-performance-dlq >/dev/null
awslocal s3api create-bucket --bucket shiphub-local-performance-documents >/dev/null
