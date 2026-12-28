# ShipHub deployment verification and recovery

| Level | Passing evidence | What it cannot establish |
| --- | --- | --- |
| 1 · Deployment | ECS has one completed deployment and all desired tasks running for each expected task revision. | Application readiness or data access. |
| 2 · Health | ALB targets are healthy. Public readiness confirms orders PostgreSQL, MongoDB and SQS. A private probe confirms tracking PostgreSQL, SQS and carrier liveness. Public internal and metrics paths return 404. | Carrier events, stored documents or seller notifications. |
| 3 · Critical journey | An authenticated seller creates an order, buys a label, reads the stored label and sees the shipment become Delivered. A seller Socket.IO subscription opened before event submission receives the final event. | Telemetry delivery or broader use cases. |
| 4 · Telemetry | Every service logs the run ID, one X-Ray trace spans all three services, and CloudWatch reports each run milestone's metric observation. | Every business workflow, load behavior or future availability. |
| Full end-to-end | Levels 1–4 succeed against the same deployed revisions and fresh seller journey. | Other carriers, scenarios or customers. |

## Deploy, verify and tear down

For an existing `shiphub-lab` deployment, keep its state directory throughout verification and teardown. Use the [Fargate deployment setup](deployment.md) for credentials, the budget alert and the MongoDB allowlist. Run the same CI commands in [the workflow](../../../../.github/workflows/ci.yml). Locally, Compose still sends OTLP to Jaeger and scrapes the three services with Prometheus.

```bash
export AWS_REGION=ap-southeast-2
# For a fresh lab only, choose a state directory.
export SHIPHUB_DEPLOY_STATE="$(mktemp -d /tmp/shiphub-lab.XXXXXX)"
# Set the configured AWS profile, ADMIN_EMAIL and MONGO_PARAMETER_NAME.
bash infra/aws/deploy/budget.sh verify
export IMAGE_SHA="$(bash infra/aws/deploy/lab.sh snapshot)"
bash infra/aws/deploy/lab.sh foundation
# If your MongoDB provider filters IPs, allow the printed NAT IP before release.
bash infra/aws/deploy/lab.sh release
node infra/aws/deploy/verification/verify.mjs
```

`snapshot` hashes an archive of application inputs from the working tree. This supports verification of an uncommitted application snapshot. A clean commit still works with `IMAGE_SHA="$(git rev-parse HEAD)"` when releasing that commit. For an existing deployment, use the SHA from the successful release. You can also run `env -u IMAGE_SHA node infra/aws/deploy/verification/verify.mjs` to detect it. Detection requires exactly one completed local release record whose three task definitions match ECS in the selected foundation and MongoDB binding. Keep `SHIPHUB_DEPLOY_STATE` and `SHIPHUB_TASK_MONGO_PARAMETER` set as they were during release. Fault drills require an explicit base `IMAGE_SHA`.

Socket.IO uses long polling so the seller keeps a live subscription through either front door. The test submits each carrier milestone through the private carrier endpoint and waits for that status before submitting the next one.

Save the verifier output, the named dashboard, and the X-Ray trace for the printed run ID before cleanup. Run drills below one at a time. Finish with `bash infra/aws/deploy/lab.sh destroy` and keep the Budget. Retain the teardown lines for zero ECS tasks/services, the deleted NAT gateway, released public IPv4 allocation, and absent ALB and RDS instance. The dashboard and log groups are removed with their stacks. If you created a MongoDB instance specifically for this lab, also verify removal with its provider.

## CloudWatch metric cardinality

The collector scrapes loopback and exports EMF into `ShipHub/Day42`. Each listed service value makes one billable series per metric. The exporter disables dimension rollups. Sydney's first paid tier is **$0.30 per series-month**, prorated by active hours and before any Free Tier allowance. The following assumes steady single-task operation and gives a maximum of **14 series or $4.20 per full month**, approximately $0.0058 per active hour. EMF log ingestion/storage, dashboard, alarms and X-Ray usage have separate pricing. [Sydney AWS Price List](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonCloudWatch/current/ap-southeast-2/index.json) · [CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/)

| Metric | Service dimension values | Series | Full-month cost |
| --- | --- | ---: | ---: |
| `shiphub_order_creations_total` | order-service | 1 | $0.30 |
| `shiphub_labels_total` | order-service | 1 | $0.30 |
| `shiphub_operation_failures_total` | order-service, tracking-service, carrier-mock | 3 | $0.90 |
| `shiphub_ready_tasks` | order-service, tracking-service, carrier-mock | 3 | $0.90 |
| `shiphub_verification_completed_at_milliseconds` | order-service, tracking-service, carrier-mock | 3 | $0.90 |
| `up` | order-service, tracking-service, carrier-mock | 3 | $0.90 |

The dashboard displays application readiness for each single-task service and the ALB's healthy target count for the API. Readiness has a missing point if the sidecar or task disappears. Carrier readiness covers its process because it has no datastore. The failure counters count service-local errors, including retries. One failed workflow can appear in more than one service.

Run verification serially. The delivery writes a timestamp observation to each service's gauge and includes the same timestamp, event ID and correlation ID in its log. The verifier requires each exact value in CloudWatch's one-minute maximum series and confirms the same carrier-origin trace appears under the indexed X-Ray annotation. Overlapping verification runs can overwrite the gauge. The verifier fails if it cannot match the value. Correlation IDs stay in logs and X-Ray annotations. Metric dimensions contain only the fixed service names. [ADOT CloudWatch metrics](https://aws-otel.github.io/docs/getting-started/cloudwatch-metrics/) · [X-Ray filter expressions](https://docs.aws.amazon.com/xray/latest/devguide/xray-console-filters.html)

## Fault drills and evidence

Before each change save the active task revision or the original inline IAM policy in a private temporary file. Run the same verifier before the change, after the relevant observation turns red, and after recovery. Record UTC timestamps for each IAM edit, the first AWS denial, the restoration and the first successful observation. Report elapsed seconds from edit to denial and restoration to success. Use the run's ID and delivery event in Logs Insights. Read the raw error field or collector event for the exact message, replacing the AWS account ID wherever it appears.

| Change | Expected first failure | Evidence and recovery |
| --- | --- | --- |
| Remove `sqs:SendMessage` by hand from the API task role's `ShipHubTrackingEnqueue` policy. Keep `sqs:GetQueueAttributes`. | Level 3. Shipment progression stops even with healthy tasks. | API log outcome `queue_failed` includes the SDK error. Carrier records webhook retries and the final HTTP status. Restore the saved IAM policy and rerun. |
| Register a carrier revision with `SHIPHUB_WEBHOOK_URL` ending in `/api/v1/webhooks/broken`. Update the carrier service and wait for stability. | Level 3. Carrier liveness stays green. | Carrier log outcome `webhook_delivery_failed` includes HTTP status and attempts. Restore the original task revision and wait for stability. |
| Remove only `xray:PutTraceSegments` from the tracking task role's `ShipHubTelemetry` policy. | Level 4 traces, after delivery and logs pass. | The tracking collector log reports the exact export error. Restore the saved IAM policy and confirm a fresh run includes tracking spans again. |

For the wrong revision drill set `VERIFY_CARRIER_REVISION` to the full replacement task-definition ARN during the broken run, so level 1 can confirm that ECS settled on the intended drill revision. Unset it after restoration. For temporary task revisions select `containerDefinitions` from the existing task definition and retain its registration fields. Change the carrier container's environment, leaving its secrets references and sidecar intact. The verifier also accepts the expected drill revision through `VERIFY_API_REVISION` or `VERIFY_TRACKING_REVISION` where needed.

### Check that missing telemetry fails

- Logs. Deploy a temporary carrier revision with `LOG_LEVEL=error`, set `VERIFY_CARRIER_REVISION` to its ARN, and run a fresh verification. This suppresses the successful delivery log. Restore the previous revision.
- Traces. Use the tracking X-Ray permission drill above.
- Metrics. Temporarily remove the tracking role's CloudWatch Logs EMF statement from `ShipHubTelemetry` and keep its X-Ray statement. The tracking app log and trace still use their normal paths. The first failure should name the missing tracking metric. Restore the saved policy.

Each run must fail at the named signal and return non-zero. Keep the final passing output after restoring each change. The offline verifier tests also cover absent telemetry and unrelated run evidence.

### Observed evidence

AWS STS returned `Your session has expired. Please reauthenticate using 'aws login'.` No AWS resources were created by this run. The live verification, exact drill errors, IAM propagation measurements and cloud teardown inventory remain unobserved.

Local checks passed after the stale PostgreSQL containers were recreated with their existing volumes and the repository's TLS entrypoint. The prior startup error was `The server does not support SSL connections`. Orders readiness then reported PostgreSQL, MongoDB and SQS as `ok`. Tracking readiness reported PostgreSQL and SQS as `ok`. Prometheus reported `up=1` for all three services. Jaeger returned local carrier trace `d19bad804b47cfffaa132c615a9c2777` with operation `carrier.webhook` and correlation ID `day42-local-jaeger`.

The pinned collector sent three X-Ray documents under one trace with `correlationId` in each annotation against a loopback AWS API stub. The EMF exporter recovered from a missing log stream with `CreateLogStream` followed by `PutLogEvents`. The stub received readiness, verification and order counter samples with only the `service` dimension. Offline regression tests rejected each missing signal and unrelated delivery records. Lint, the frontend build, migration validation, the deployment plan and rollback checks, 142 backend tests and 38 carrier tests passed locally.

#### Live trace propagation failure

Run `day42-6180f5ee-a4ab-4f4a-a451-21ecacc13bcd` reached Delivered and passed the per-service log checks. The verifier then printed `FAIL 4 telemetry — 4 traces missing for order-service, tracking-service.` X-Ray and the delivery logs showed three trace IDs for the same event. The carrier webhook opened one trace, the order API ingress and SQS worker shared a second, and the private callback opened a third. A loopback test reproduced the cause. Explicit injection and Undici auto-instrumentation sent two `traceparent` headers on each HTTP hop, so the receiving propagator rejected the combined value. The fix skips Undici injection when the request already carries `traceparent`. The regression test confirms both HTTP boundaries keep the original trace ID and requests without an explicit header still get automatic propagation. The three exact delivery metric points were present in CloudWatch for this run. The fixed release still needs a fresh live verification.
