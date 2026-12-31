# ShipHub operations runbook

## Access and the first five minutes

Work from the repository root. Use the Sydney lab operator role for AWS and the approved MongoDB project for provider metrics. Read access covers CloudFormation, ECS, ELB, CloudWatch Logs and alarms, X-Ray, SQS attributes, RDS metadata, SNS subscription status and AWS Budgets. Deploy, scale, rotate and teardown operations need operator permissions and explicit authorization for the target lab. Use a test seller and the simulated carrier. Keep [deployment verification](../infra/aws/deploy/runbooks/deployment-verification.md) and the [production readiness checklist](PRODUCTION-READINESS.md) open.

1. Record UTC time and confirm which environment owns the alarm. Set the profile and region shown below, and set `SHIPHUB_DEPLOY_STATE` to the saved directory for this deployment. Keep commands that read credentials out of transcripts.
2. Run the first command from the alarm description. Check ECS and the public readiness endpoint. A readiness failure can be caused by an API task, PostgreSQL, MongoDB or SQS.
3. Open **CloudWatch → Dashboards → ShipHub-Lab-ap-southeast-2**. Compare the alarm timestamp against readiness, queue age and recent errors. Use a correlation ID to find the corresponding trace in X-Ray.
4. Record affected workflows, last known good revision, and any intentional deployment or drill. Escalate to the lab operator before making changes. Keep the original and replacement values for any manual change, with secrets represented only by parameter names or version numbers.

```bash
export AWS_PROFILE=shiphub-admin AWS_REGION=ap-southeast-2
date -u +%FT%TZ
aws sts get-caller-identity --query 'length(Account)' --output text
export SHIPHUB_DEPLOY_STATE=/path/to/saved/deployment-state
bash infra/aws/deploy/lab.sh status
```

Replace the example state path with the one used at deployment. The default state directory is `/tmp/shiphub-lab-<uid>-<account>-<region>`. The identity command returns the account ID length. Compare the selected profile against the operator's approved account in your own session. Mask the account ID and personal email addresses in evidence. The [persistent CloudWatch alarm stack](../infra/aws/deploy/runbooks/operations-evidence.md#persistent-alarm-migration) has its own queue procedures and is independent of lab teardown. For queue alarms, read the queue URLs from the saved events outputs and set `TRACKING_QUEUE_URL` and `TRACKING_DLQ_URL` privately before running their first commands.

```bash
jq -er '.TrackingQueueUrl, .TrackingDlqUrl' "$SHIPHUB_DEPLOY_STATE/events.json"
```

## Dashboard guide

| Widget | Normal for the single-task lab | Worry when |
| --- | --- | --- |
| Front door requests | Traffic follows the test window. Idle minutes can have zero requests. | Requests drop to zero during expected traffic or climb beyond the tested profile. Compare ALB target requests with CloudFront viewer requests when CloudFront is enabled. |
| Front door errors | No sustained ALB or target 5xx. Some 4xx can come from invalid credentials or a planned stress test. | 5xx persist, or 4xx rise with failed sign-ins or rejected webhooks. Inspect status codes before latency. |
| Front door latency (seconds) | Percentiles track the endpoint mix. Compare like workloads and use the [performance test guide](../infra/aws/deploy/runbooks/performance-testing.md) for endpoint-specific targets. | The same workload becomes slower or breaches its target. Sydney rates already breached the recorded latency targets. |
| order-service · utilization and readiness | App readiness 1 and one healthy ALB target. | Readiness is zero or missing, healthy targets drop, or CPU or memory climbs persistently. |
| tracking-service · utilization and readiness | App readiness 1 and worker CPU and memory below their limits. | Readiness drops or disappears, or utilization rises alongside growing queue age. |
| carrier-mock · utilization and readiness | App readiness 1 and modest CPU and memory during test traffic. | Readiness drops or disappears, or utilization rises with quote failures and webhook retries. |
| Orders, labels and failures | Orders and labels move during an active journey. Failures are normally zero. | Labels stop while orders continue, or failures persist. One workflow can increment several services' failure counters. |
| Tracking queue and dead-letter queue | Visible and in-flight messages drain, age stays low, and dead letters are zero. | Age and message counts climb across minutes, deletes stop during load, or dead letters appear. |
| ShipHub alarms | Applicable CloudWatch alarms return to `OK` at steady state. | `ALARM` outside an approved drill, or `INSUFFICIENT_DATA` persists after startup. Inspect actions and alarm history separately. |
| Recent errors | Empty or explained by a known test. | New failure patterns, permission denials, queue retries, or collector export errors repeat. |

## Alarm procedures

### API has no healthy tasks
<!-- alarm: ApiNoHealthyTasks -->

- **Meaning** — The ALB healthy-target count fell below one in three of five one-minute periods. Metric math fills missing samples with zero.
- **Affected users** — Sellers and admins can lose the portal and API. Tracking callbacks can also be delayed while the API recovers.
- **Expected during** — The approved scale-to-zero drill, initial startup, or teardown.

1. Check the API, ALB and dependencies.

   ```bash
   bash infra/aws/deploy/lab.sh status
   ```

2. Set `CLUSTER` from the saved foundation outputs. Check desired, running and pending task counts. If desired is zero outside a planned shutdown, confirm the lab operator's intended count before restoring it.

   ```bash
   aws ecs describe-services --cluster "$CLUSTER" --services shiphub-lab-api --query 'services[].{desired:desiredCount,running:runningCount,pending:pendingCount,rollout:deployments[0].rolloutState}'
   ```

3. If desired is one and running stays zero, use ECS service events to inspect startup failures. If tasks start but stay unhealthy, check the target state and dependency readiness before rolling back.

   ```bash
   aws ecs describe-services --cluster "$CLUSTER" --services shiphub-lab-api --query 'services[0].events[0:5].message'
   bash infra/aws/deploy/lab.sh status
   ```

- **Fixed when** — One API task is running and healthy, public readiness is OK, and the alarm returns to `OK`. Use the deployment verification journey to confirm seller and tracking recovery.

### Tracking queue backlog
<!-- alarm: TrackingQueueDepthAlarm -->

- **Meaning** — At least 100 visible messages were reported in each of five one-minute periods.
- **Affected users** — Shipment updates and tracking documents can arrive late.
- **Expected during** — An approved backlog drill or a planned worker pause while events continue to arrive.

1. Check the main queue's visible count.

   ```bash
   aws sqs get-queue-attributes --queue-url "$TRACKING_QUEUE_URL" --attribute-names ApproximateNumberOfMessages
   ```

2. Compare visible messages, oldest age, and deletes in CloudWatch. Check the worker rollout and recent errors before changing capacity.

   ```bash
   aws ecs describe-services --cluster "$CLUSTER" --services shiphub-lab-tracking --query 'services[].{desired:desiredCount,running:runningCount,pending:pendingCount,rollout:deployments[0].rolloutState}'
   ```

3. Restore worker health or roll back the failing revision. Watch the queue drain and use the dead-letter procedure if errors are exhausting retries.

- **Fixed when** — Visible depth and age decline under normal traffic, deletes resume, and the alarm returns to `OK`.

### Tracking dead-letter queue
<!-- alarm: TrackingDeadLetterQueueAlarm -->

- **Meaning** — At least one failed tracking message is visible in the dead-letter queue.
- **Affected users** — Affected shipments can miss status or document updates.
- **Expected during** — An approved failure and retry drill using a synthetic shipment.

1. Check the dead-letter count without consuming messages.

   ```bash
   aws sqs get-queue-attributes --queue-url "$TRACKING_DLQ_URL" --attribute-names ApproximateNumberOfMessages
   ```

2. Correlate Tracking Service errors and X-Ray traces with the alarm window. Get explicit approval before redrive or deletion. Validate the fix on a fresh synthetic shipment first.

   ```bash
   bash infra/aws/deploy/lab.sh status
   node infra/aws/deploy/verification/verify.mjs
   ```

- **Fixed when** — The cause is resolved, the fresh journey completes, and approved disposition of failed messages brings the dead-letter count to zero and the alarm to `OK`.

### Persistent tracking queue backlog
<!-- alarm: PersistentTrackingQueueDepthAlarm -->

- **Meaning** — The persistent queue has at least 100 visible messages in each of five one-minute periods.
- **Affected users** — Shipments using this queue can receive delayed updates.
- **Expected during** — An approved pause of the persistent consumer while producers remain active.

1. Resolve the queue URL for the incident. This queue belongs to the persistent alarm stack and is outside the disposable lab.

   ```bash
   aws sqs get-queue-url --queue-name shiphup-tracking-event
   ```

2. Set `PERSISTENT_QUEUE_URL` to the returned URL and read counts.

   ```bash
   aws sqs get-queue-attributes --queue-url "$PERSISTENT_QUEUE_URL" --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible
   aws cloudwatch describe-alarms --alarm-names ShipHub-TrackingQueueDepthAlarm --query 'MetricAlarms[0].StateValue' --output text
   ```

3. Compare the oldest message age and delete rate in CloudWatch. Ask the persistent queue owner to identify the consumer and restore its processing.

- **Fixed when** — Processing resumes, backlog and age decline, and the alarm returns to `OK`.

### Persistent tracking dead letter queue
<!-- alarm: PersistentTrackingDeadLetterQueueAlarm -->

- **Meaning** — One or more failed messages are visible in the persistent dead-letter queue.
- **Affected users** — Shipments associated with those events can miss tracking updates.
- **Expected during** — An approved synthetic failure drill on that queue.

1. Resolve the persistent dead-letter queue URL.

   ```bash
   aws sqs get-queue-url --queue-name shiphup-tracking-event-dlq
   ```

2. Set `PERSISTENT_DLQ_URL` to the returned URL and inspect message counts and the alarm without consuming messages.

   ```bash
   aws sqs get-queue-attributes --queue-url "$PERSISTENT_DLQ_URL" --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible
   aws cloudwatch describe-alarms --alarm-names ShipHub-TrackingDeadLetterQueueAlarm --query 'MetricAlarms[0].StateValue' --output text
   ```

3. Have the persistent queue owner correlate processing errors with the alarm window and obtain approval before any redrive or deletion.

- **Fixed when** — The consumer handles a fresh test event, approved handling clears the failed messages, and the alarm returns to `OK`.

### Local Prometheus service down
<!-- alarm: ShipHubServiceDown -->

- **Meaning** — Prometheus could not scrape the Order API or Tracking Service for one minute.
- **Affected users** — Local developers may lose visibility and possibly lose service access.
- **Expected during** — Local service startup, recreation or shutdown.
1. Check the Compose processes.

   ```bash
   docker compose ps
   ```

2. Compare process state with Prometheus Targets and local readiness. Restore the expected local service.

- **Fixed when** — The target is up and the alert resolves in Prometheus.

### Local Prometheus tracking queue backlog
<!-- alarm: ShipHubTrackingQueueBacklog -->

- **Meaning** — Locally scraped queue telemetry reported at least 100 visible messages for five minutes.
- **Affected users** — Local test journeys can lag.
- **Expected during** — A planned local tracking pause or backlog test.
1. Review worker logs.

   ```bash
   docker compose logs --tail 50 tracking-service
   ```

2. Confirm the deployment and queue in Prometheus. Restore consumption and compare queue age and depth.

- **Fixed when** — The queue drains and Prometheus clears the alert.

### Local Prometheus Mappls budget nearly used
<!-- alarm: ShipHubMapplsBudgetNearlyUsed -->

- **Meaning** — The Order API reported at least 90% of its configured monthly Mappls request budget for five minutes.
- **Affected users** — Address search can stop when ShipHub or Mappls reaches its limit. Manual address entry remains available.

1. Check the latest usage ratio in local Prometheus.

   ```bash
   curl -fsS --get --data-urlencode 'query=max(shiphub_mappls_monthly_usage_ratio)' http://127.0.0.1:9090/api/v1/query
   ```

2. Compare the ratio with the Mappls project console and the server’s `MAPPLS_MONTHLY_LIMIT`. ShipHub counts reserved attempts, and the project console includes usage from every key on the project.
3. Pause repeated address-search tests and use manual entry if suggestions stop. The ShipHub budget resets at the start of the next UTC month. The API reports the new month’s ratio when it next reserves a request.

- **Fixed when** — The usage ratio falls below 90% and Prometheus clears the alert.

Local alert state is available in Prometheus. The AWS SNS ALARM and OK actions apply to the CloudWatch alarms. Human notifications require a confirmed SNS subscriber.

## Routine jobs

Keep the same AWS profile, region and state directory through each job. Use `IMAGE_SHA` for the selected immutable source snapshot, `ADMIN_EMAIL` for the configured lab admin, `MONGO_PARAMETER_NAME` for the lab's existing database parameter name, and `BUDGET_EMAIL` for the approved Budget recipient. If an alarm subscription is approved, provide `ALARM_EMAIL` privately.

### Start the environment

1. Verify the Budget before provisioning. Run preflight and provision the foundation.
2. If the MongoDB provider requires an allowlist change, have its owner approve and record the temporary NAT address before deploying.
3. Continue with the deploy recipe.

```bash
bash infra/aws/deploy/budget.sh verify
bash infra/aws/deploy/lab.sh preflight
bash infra/aws/deploy/lab.sh foundation
```

Timing reference — The Sydney performance test foundation, events and runtime took about 19 minutes. During initial deployment expect missing health data until the API becomes healthy. The API alarm is created by release or the alarms job. The SQS alarms depend on traffic.

### Deploy

1. Select a tested immutable release. Record the current healthy revision and keep it available for rollback. Check migration compatibility before applying the release.
2. Run release and verify the full journey before sending load.

```bash
bash infra/aws/deploy/lab.sh release
node infra/aws/deploy/verification/verify.mjs
```

Timing reference — The performance test candidate migration took 66 seconds and the ECS stack update took 160 seconds. Add image publication and the deployment verification journey. A healthy rolling deploy should keep the API alarm in `OK`. Queue alarms can fire if the worker stops processing for long enough.

For an alarm-only change on an existing lab, verify the current release first, then update the events and observability stacks with the approved subscription settings.

```bash
bash infra/aws/deploy/lab.sh alarms
```

### Activate seller-scoped order idempotency on an existing MongoDB database

1. Deploy the new API and all order-writing workers. The deployment migration prepares the compound unique index and backfills existing keys while the legacy global index continues enforcing uniqueness. The backfill uses the original seller recorded on an existing import job. When the original seller is unavailable, it uses the order's current seller.
2. Verify that all API and bulk import revisions that write to the same database are running the upgraded code and that older tasks have stopped. Keep the global index in place while any old writer is active.
3. In the upgraded application runtime with access to the database, run the finalization command with `MONGODB_URI` supplied by the deployment's secret configuration. It picks up orders created during rollout, checks their seller scopes, and drops the legacy index. The command can be rerun after an interruption.

```bash
npm run migrate:order-idempotency
```

Verify that two test sellers can each create an order with the same idempotency key and that retrying either request replays its own order. After finalization, use a release that understands seller scopes for rollbacks. Once sellers reuse a key, recreating the global index requires resolving those duplicates. New databases use the compound index from their first deployment.

### Roll back an application release

1. Identify the last verified immutable release and confirm it works with the current schema. Set `IMAGE_SHA` to its saved snapshot and retain the matching state. Record the starting revision.
2. Apply the previous release through CloudFormation to keep the stack aligned. Check the active revisions and rerun the journey.

```bash
bash infra/aws/deploy/lab.sh release
node infra/aws/deploy/verification/verify.mjs
```

Timing — The API revision rollback rehearsal took 164 seconds to restore the saved revision. Allow additional time for the full deployment verification. A healthy rollback should retain API availability. Watch queue age and API health if a task fails to start. An incompatible data migration requires a separate recovery procedure.

For an API-only rollback with a compatible worker and schema, set `PREVIOUS_API_TASK_ARN` privately to the saved task revision and update the lab service stack. The revision check returns `True` after ECS selects the expected revision.

```bash
aws cloudformation deploy --stack-name shiphub-lab-services --template-file infra/aws/deploy/cloudformation/services.yml --parameter-overrides "ApiTask=$PREVIOUS_API_TASK_ARN" --tags Project=shiphub-lab --no-fail-on-empty-changeset
aws ecs wait services-stable --cluster "$CLUSTER" --services shiphub-lab-api
aws ecs describe-services --cluster "$CLUSTER" --services shiphub-lab-api --query "services[0].taskDefinition == '$PREVIOUS_API_TASK_ARN'" --output text
bash infra/aws/deploy/lab.sh status
node infra/aws/deploy/verification/verify.mjs
```

### Rotate the lab admin password

Parameter name — `/shiphub-lab/runtime/api/admin-password`. Schedule a lab maintenance window because replacement tasks bootstrap the configured admin account. Record the version metadata, rotate, and verify with the new version through the standard verifier. To recover after a failed cutover, set `PREVIOUS_PASSWORD_VERSION` to the numeric version printed by rotation, restore that value as a fresh version, and verify again.

```bash
date -u +%FT%TZ
bash infra/aws/deploy/lab.sh rotate-admin-password
node infra/aws/deploy/verification/verify.mjs
date -u +%FT%TZ
```

```bash
bash infra/aws/deploy/lab.sh rotate-admin-password "$PREVIOUS_PASSWORD_VERSION"
node infra/aws/deploy/verification/verify.mjs
```

Timing — Reserve **15 minutes** for the API rollout and verification. This is a planning estimate. A prior API revision change took 164 seconds, and the password rotation itself has no live timing yet. The command reports elapsed seconds after readiness passes. A healthy rolling rotation should leave alarms in `OK`. The lab API healthy-task alarm can fire if readiness drops, and the lab backlog or dead-letter alarm can fire if tracking callbacks stall or exhaust retries.

### Tear down

1. Before provisioning, book the peer and obtain approval for a teardown window on the same Sydney calendar day. Reserve 45 minutes before the deadline for teardown and verification. If the peer is delayed, capture available evidence, end the exercise with enough time for cleanup, and schedule another same-day drill. Confirm all intended data can be deleted. Check whether an external MongoDB address was added specifically for this lab and arrange its removal with the owner.
2. Run teardown in the same profile and state directory. If CloudFormation reports a failed deletion, capture the failing resource and retry after resolving the dependency.
3. Verify the Budget and retain the exact-resource teardown output. Confirm zero ECS tasks and verify deletion of the ALB, RDS instance, NAT gateway and public IPv4 allocation. Record the deployment and verified teardown timestamps with the Sydney date and UTC offset. Record any provider resource still in use.

```bash
bash infra/aws/deploy/lab.sh destroy
bash infra/aws/deploy/budget.sh verify
```

Timing reference — The recorded teardown rehearsal took **21 minutes 22 seconds**, including 770 seconds for the foundation stack. The lab removes the observability stack before shutting down services. An already queued notification may still arrive during cleanup. [teardown evidence](../infra/aws/deploy/runbooks/operations-evidence.md#aws-teardown-rehearsal)
