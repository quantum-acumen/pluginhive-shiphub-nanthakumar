# ShipHub performance testing and bottleneck investigation

The traffic assumptions fit a small pilot with a single task per service. Rates assume six quote comparisons per second across active sellers at the busiest point. Webhooks assume one tracking event per second from the simulated carrier. Replace these estimates with observed usage when it exists.

| Endpoint and success response | Expected peak | p95 | p99 | Failure rate |
| --- | ---: | ---: | ---: | ---: |
| `POST /api/v1/orders/:id/rates` returns HTTP 200 and at least one quote | 360/min | <300 ms | <600 ms | <1% |
| `POST /api/v1/webhooks/carriers/parcelpost` returns HTTP 202 with the submitted event ID | 60/min | <200 ms | <400 ms | <1% |

The webhook target covers the enqueue acknowledgment. Use the deployment verification journey and tracking worker logs to check delivery after acknowledgment. The k6 failure rate includes unexpected HTTP responses, invalid response shapes, and transport failures. A run also fails if k6 drops arrivals or does not complete every scheduled request. Ramp investigations compare the per-stage results.

| Profile | Rates arrivals/min | Webhook arrivals/min | Schedule |
| --- | --- | --- | --- |
| Smoke | 12 | 12 | 15 seconds, three requests |
| Load | 360 | 60 | Three minutes |
| Stress | 360, 720, 1,080 | 60, 120, 180 | One minute at each rate, ten seconds between steps |
| Spike | 360, 1,080, 360 | 60, 180, 60 | 15 seconds, 30 seconds, 15 seconds |

The tests use k6's open arrival model and cap each stage at ten VUs. Run one workload at a time. The harness provisions two authenticated sellers with an active mock ParcelPost account each and eight pending orders. It checks that both sellers get a real quote before timing begins. The webhook script uses a fresh bought mock label per event and signs the exact JSON bytes with the same hex HMAC-SHA256 contract as Carrier Mock. Before/after webhook runs need fresh shipments in the same starting state because successful requests change shipment state. Record the fixture size and characteristics, revision, runner, rate, endpoint path, cache conditions and UTC window for each side. [k6 constant arrival rate](https://grafana.com/docs/k6/latest/using-k6/scenarios/executors/constant-arrival-rate/)

## Local verification

Initialize the local PostgreSQL TLS material as described in the [Fargate deployment runbook](deployment.md) and configure the ignored local `.env`. Use a separate Compose project. The override directs SQS and S3 to a disposable local emulator with dummy credentials.

```bash
lab=(docker compose -p shiphub-performance -f docker-compose.yml -f infra/aws/deploy/load/compose.yml)
"${lab[@]}" up -d --wait api tracking-service jaeger redis
"${lab[@]}" build runner
curl -fsS http://127.0.0.1:4400/health/ready
curl -fsS http://127.0.0.1:4408/health/ready
fixtures=$(mktemp -d)
SHIPHUB_LOAD_ORIGIN=http://127.0.0.1:4400 node --env-file=.env \
  infra/aws/deploy/load/seed.mjs "$fixtures/sessions" smoke --rates-only
export SHIPHUB_LOAD_SELLER_TOKENS="$(cat "$fixtures/sessions/tokens")"
"${lab[@]}" run --rm --no-deps -e SHIPHUB_LOAD_SELLER_TOKENS runner rates smoke local-rates-smoke
"${lab[@]}" run --rm --no-deps -e SHIPHUB_LOAD_SELLER_TOKENS runner webhook smoke local-webhook-smoke
unset SHIPHUB_LOAD_SELLER_TOKENS
rm -r "$fixtures"
"${lab[@]}" down -v
```

Use the workspace's CI workflow commands with disposable databases. A hosted GitHub Actions result requires a pushed revision. Keep original fixture credentials in environment variables or a private temporary directory. The optional `SHIPHUB_LOAD_SELLER_TOKENS` accepts the two fixture seller sessions for repeat runs within their lifetime, which avoids repeatedly calling the login endpoint during setup.

## Sydney deployment and runner

1. Verify the existing Budget alert, then use the [deployment verification procedure](deployment-verification.md) on an isolated lab. Keep the same profile, region and private `SHIPHUB_DEPLOY_STATE` throughout. Run the complete deployment verifier against the deployed revisions before generating load. Confirm the lab is using Carrier Mock, disposable test orders and a dedicated datastore.
2. Publish the runner to the lab ECR repository. The runner uses the lab API execution role solely to retrieve the required secrets, pull the image and write CloudWatch logs. It always uses the first private subnet and the existing carrier security group to reach the API over private DNS. Both measured paths use that internal ECS API address. CloudFront and ALB latency are outside this measurement. The runner has no application task role.
3. Save the two JSON evidence objects printed at the end of each run. One holds k6's percentiles and threshold outcomes. The other holds the UTC window, busiest minute, status breakdown by stage, and correlation IDs for the five slowest successful requests.

```bash
umask 077
export AWS_PROFILE=shiphub-admin AWS_REGION=ap-southeast-2
export SHIPHUB_DEPLOY_STATE=/tmp/shiphub-performance-aws
evidence=$(mktemp -d)
set -o pipefail
bash infra/aws/deploy/load/fargate.sh publish
bash infra/aws/deploy/load/fargate.sh run rates smoke rates-smoke
bash infra/aws/deploy/load/fargate.sh run webhook smoke webhook-smoke
bash infra/aws/deploy/load/fargate.sh run rates load rates-before | tee "$evidence/rates-before.log"
bash infra/aws/deploy/load/fargate.sh run webhook load webhook-before | tee "$evidence/webhook-before.log"
```

The Fargate wrapper returns the task exit code and deregisters the runner revision. Keep the runs separate. Use the same launch position and workload after the candidate fix. Use `stress` after the fixed load runs and record the highest passing step and the first limit reached. A bounded stress run that passes every step establishes a tested lower bound for capacity.

## Evidence and decision

1. Check failures first. Review the sanitized status and failure code lines before looking at the latency distribution. Look up a failed request's correlation ID in the API and tracking logs. Separate HTTP 429, queue errors, invalid fixtures and drops reported by k6. Compare successful throughput and failure rate when interpreting a latency change, since fast errors can lower percentiles.
2. Pass the runner's `busiestUtcMinute` to `bash infra/aws/deploy/load/saturation.sh <minute>`. The output uses one-minute CloudWatch samples for ECS CPU and memory, RDS CPU, free memory, connections, IOPS and disk queue, and SQS depth, in-flight messages and oldest message age. Retry after CloudWatch publishes the minute. Record missing points as unavailable alongside the queue activity counts. Capture CPU, connections and storage from the isolated MongoDB provider's metrics for the same minute, with its native resolution noted.
3. Match the slowest successful correlation IDs to traces. In X-Ray use `annotation.correlationId = "<correlation-id>"` within the recorded run window. Save one trace for each side and run `node infra/aws/deploy/load/span-times.mjs trace.json` on the X-Ray batch-get response or a Jaeger trace response. The script subtracts the union of direct child intervals clipped to the parent's lifetime. Async work outside the parent is visible separately. Record the span's elapsed and self times together with the saturation evidence.
4. Write one hypothesis and make one change. Repeat both workloads at the same arrival rates and place using equivalent fixture data. Retain the change only if the repeated result improves the target without raising failures or reducing accepted throughput. If it does not, restore it and document the result. Compare the stress result to the relevant service quota or configured limit and price only the change you would actually make.
5. Save the budget, deployment verification result, two pairs of k6 summaries, busiest-minute saturation, both traces, and the stress ceiling and decision before teardown. Strip the AWS account ID, access tokens, connection strings, signatures, presigned URLs and sensitive trace details from any published evidence.

Run `bash infra/aws/deploy/lab.sh destroy` in the same region and state directory on the day of the test. Confirm the ECS cluster has zero services and tasks before removal, then confirm that the ALB and RDS are absent, the NAT gateway is deleted and its public IPv4 has been released. Verify the Budget again after cleanup. Remove the temporary MongoDB IP allowlist entry and any provider resources created for this lab. Preserve the redacted teardown output with the results. [Day 41 resource and pricing details](deployment.md)

## Local evidence from the deployment source snapshot

Both three-minute profiles ran in Docker on the development machine, with local PostgreSQL, MongoDB, Redis, Carrier Mock, and emulated SQS and S3. These are local-machine results.

| Workload | Window start UTC | Successful attempts | Successful throughput | p50 / p95 / p99 | Failure rate |
| --- | --- | ---: | ---: | ---: | ---: |
| Rates | 04:26:02 | 1,080 / 1,080 | 6.00 req/s | 12.96 / 24.55 / 30.94 ms | 0% |
| Webhook | 04:29:10 | 180 / 180 | 1.00 req/s | 8.08 / 15.21 / 16.51 ms | 0% |

No local arrivals dropped in either load run. Tracking logs confirmed 180 distinct webhook events processed after acknowledgment. Both local service readiness responses and the existing CI workflow checks passed.

The busiest local wall-clock minutes were 04:27 UTC for rates and 04:30 UTC for webhooks on 23 December 2026. The rows show peak sampled Docker CPU as a percentage of one core and peak sampled memory in MiB. There were two local resource samples in the rates minute and three in the webhook minute.

| Resource | Rates CPU / memory | Webhook CPU / memory |
| --- | ---: | ---: |
| Order API | 9.96% / 106.90 MiB | 4.94% / 96.84 MiB |
| Tracking Service | 0.54% / 43.44 MiB | 2.02% / 59.02 MiB |
| Carrier Mock | 1.41% / 32.55 MiB | 0.49% / 32.77 MiB |
| Orders PostgreSQL | 2.41% / 55.98 MiB | 2.91% / 54.09 MiB |
| Tracking PostgreSQL | 4.35% / 30.85 MiB | 4.41% / 31.14 MiB |
| MongoDB | 2.73% / 148.10 MiB | 51.90% / 150.20 MiB |

Emulated queue samples showed zero visible and zero in-flight messages in both minutes. The local snapshots did not measure oldest-message age. The MongoDB CPU peak is a sampled observation and does not establish sustained saturation.

The slowest successful local rates trace `ca47ed103d3710f0f954361cb8ed88f9` showed 70.02 ms elapsed and 64.55 ms self time on the API root. Its carrier HTTP child took 5.47 ms. The slowest local webhook acknowledgment trace `2d8f315fbe440a2d4dc5b3bc34ac438e` included the 16.83 ms API ingress span and a separate 32.60 ms tracking span with 20.51 ms self time. Its child callback to the order API took 12.10 ms. The self time includes uninstrumented work, so it cannot independently attribute latency to a datastore.

### Shipment callback hypothesis and local comparison

A successful carrier callback made an indexed MongoDB lookup by tracking number immediately before its guarded status update. The trial moves the tracking number and carrier code into the atomic update filter. A successful transition now needs one shipment operation where it previously needed two. A scoped read on misses still distinguishes a missing shipment, a duplicate or older event, and an invalid transition. The order update, monotonic transition rules and duplicate-event handling still apply.

Both local webhook load runs used 60 signed arrivals per minute and 180 distinct shipments pre-seeded at `LabelCreated`. The candidate ran from the same Docker network with the same supporting containers. Shipment IDs and event IDs were generated afresh because accepted webhooks change the data. The database had accumulated fixtures from earlier runs. Fixture shape and starting status matched, collection sizes differed, and the candidate setup also waited for the final label documents to become visible before timing began.

| Local measurement | Before | Candidate |
| --- | ---: | ---: |
| Rates goodput / failures | 6.00/s / 0% | 6.00/s / 0% |
| Rates p50 / p95 / p99 | 12.96 / 24.55 / 30.94 ms | 11.44 / 22.55 / 25.48 ms |
| Webhook goodput / failures | 1.00/s / 0% | 1.00/s / 0% |
| Webhook acknowledgment p50 / p95 / p99 | 8.08 / 15.21 / 16.51 ms | 7.52 / 14.84 / 16.30 ms |
| Tracking processing p50 / p95 / p99, 180 spans each | 23.63 / 31.92 / 39.28 ms | 21.63 / 28.98 / 39.53 ms |
| Private order callback p50 / p95 / p99, 180 spans each | 7.80 / 12.10 / 20.98 ms | 7.12 / 12.16 / 22.05 ms |

Tracking p95 decreased by 9.2% in this pair. The callback median decreased while its p95 and p99 increased. This pair establishes a local directional result with mixed tail behavior. Candidate trace `d1a016d00e2d632ca46b5ef74c38fbcc` had 39.44 ms elapsed and 24.22 ms self time on `tracking.process`, including a 15.22 ms order callback child. The baseline example appears above. These two traces are the slowest successful k6 requests by acknowledgment latency on each side, so they illustrate individual work and variability.

The local post-change stress run accepted 60/60 at 60/min and 120/120 at 120/min. At 180/min it accepted 120/180 and returned 60 HTTP 429 responses with `RATE_LIMITED`. The passing 120/min step recorded p50 7.31 ms, p95 14.81 ms and p99 16.42 ms. This is an application admission ceiling for the tested source IP. It was the same before the change. Keep the limit at twice the assumed busiest traffic, with USD 0 incremental infrastructure cost. The test did not establish a database capacity ceiling.

## Sydney results

The USD 5 monthly AWS Budget and its actual-cost alert at 80% were verified before provisioning. CloudFormation created the dedicated AWS lab in `ap-southeast-2`. Before any k6 traffic, Day 42 passed ECS rollout, public and private readiness, a delivered shipment with a readable label and a live seller notification, and cross-service logs, traces and metric observations. The verification run was `day42-eff3e31f-7f49-4c77-b7c3-ad77b8eb1353`, with trace `1-bd86204f-54e3b4784abaa147609a2afd`. PostgreSQL connectivity used TLS 1.3. The lab used the existing dedicated MongoDB database and the test targeted ShipHub and Carrier Mock paths.

The first Fargate runner stopped before k6 started because the execution role permits CloudWatch streams under `ecs/api/`, and the test task requested `ecs/k6/`. The runner now uses the execution role's authorized stream prefix.

The Sydney rates smoke returned three valid quotes, with zero failures and zero dropped arrivals. It failed the 300 ms p95 target with p50 529.34 ms, p95 535.24 ms and p99 535.77 ms. The slowest trace, `1-6c7218c5-ada6d90c72da53665762c310`, shows 526.06 ms of API self time within a 535.70 ms span. The carrier HTTP child took 9.64 ms. The passing delivery verification and valid smoke responses supported proceeding at the planned arrival rates to diagnose the latency breach.

A same-subnet diagnostic used one warm connection per datastore and measured five operations each. MongoDB `ping` had min/median/max 153.21/153.89/154.32 ms. RDS `SELECT 1` had min/median/max 1.01/1.17/1.69 ms. The rates path reads the seller account and order from MongoDB, and the order response path also checks for a shipment when a generated label is absent. The probe identifies a high MongoDB round-trip cost. It does not establish MongoDB CPU saturation, hosting-tier limits, or the cause of the observed network and server time.

### Sydney Fargate load comparison

| Run | Started UTC | Successful requests | Goodput | p50 / p95 / p99 | Failure rate | Dropped |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Rates before | 04:51:52 UTC | 1080 | 5.99/s | 474.40 / 537.58 / 610.71 ms | 0.00% | 0 |
| Rates candidate | 05:08:23 UTC | 1080 | 5.98/s | 473.54 / 532.57 / 650.64 ms | 0.00% | 1 |
| Webhook before | 04:58:05 UTC | 180 | 1.00/s | 9.76 / 20.26 / 40.08 ms | 0.00% | 0 |
| Webhook candidate | 05:14:47 UTC | 180 | 1.00/s | 8.96 / 11.54 / 26.31 ms | 0.00% | 0 |

The rates targets were 300 ms p95 and 600 ms p99. The webhook acknowledgment targets were 200 ms p95 and 400 ms p99. Both failure-rate targets were below 1%.

### Saturation in each busiest UTC minute

| Metric | Rates before 04:52 | Rates candidate 05:10 | Webhook before 04:59 | Webhook candidate 05:15 |
| --- | ---: | ---: | ---: | ---: |
| Order API CPU / memory (%) | 27.61 / 13.23 | 22.34 / 13.57 | 14.19 / 12.70 | 16.00 / 12.21 |
| Tracking Service CPU / memory (%) | 11.39 / 17.77 | 11.01 / 15.04 | 14.72 / 17.58 | 16.93 / 17.38 |
| Carrier Mock CPU / memory (%) | 12.31 / 10.94 | 11.80 / 10.74 | 10.36 / 11.13 | 9.64 / 10.94 |
| RDS CPU (%) / freeable memory (MiB) | 4.01 / 198.36 | 4.93 / 192.66 | 4.40 / 201.14 | 4.59 / 194.82 |
| RDS connections / disk queue depth | 3 / 0.0001 | 3 / 0.0001 | 2 / 0.0014 | 2 / 0.0023 |
| RDS read / write IOPS | 0.00 / 0.28 | 0.00 / 0.18 | 0.00 / 2.68 | 0.00 / 4.07 |
| SQS visible / in flight / oldest age (s) | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 1 / 0 | 0 / 1 / 0 |
| SQS sent / deleted | 0 / 0 | 0 / 0 | 60 / 60 | 60 / 60 |

Each column covers a 60-second CloudWatch sample. The lab used one task per service, one Sydney RDS instance with two logical databases, the existing dedicated MongoDB database, and one simulated carrier. MongoDB resource utilization required provider-side telemetry and remained unavailable.

### Webhook processing evidence

| Run | Matched events | Queued-to-processed p50 / p95 / p99 | Worker retries | X-Ray trace from the slowest acknowledgment |
| --- | ---: | ---: | ---: | --- |
| Before | 180 | 666 / 742 / 812 ms | 0 | `1-c4467b8a-5d4dc8356a47afe6a1f50f2d` |
| Candidate | 180 | 506 / 560 / 625 ms | 0 | `1-66476c35-29e685ff6006dc5fa4a0a5da` |

Before trace `tracking.process` elapsed 680.90 ms with 52.72 ms self time. Its Order API callback child elapsed 628.18 ms with 628.18 ms self time.

Candidate trace `tracking.process` elapsed 481.80 ms with 10.62 ms self time. Its Order API callback child elapsed 471.18 ms with 471.18 ms self time.

The change reduced Sydney queued-to-processed p95 by **24.5%**, from 742 ms to 560 ms, with all 180 accepted events processed and zero worker retries on either side. The callback in the sample traces fell from 628.18 ms to 471.18 ms, consistent with eliminating one measured MongoDB round trip. Rates missed both latency targets before and after. The later rates run recorded one dropped k6 iteration while completing all 1,080 scheduled endpoint requests, so it also failed the drop threshold.

Both passes ran in the same private subnet in `ap-southeast-2a`. The Order API stayed in `ap-southeast-2a`, Carrier Mock stayed in `ap-southeast-2b`, and Tracking Service moved from `ap-southeast-2b` to `ap-southeast-2a` during rollout. Fresh fixtures reproduced the same shipment starting status, request shape and seller assignments. They used new IDs and ran against a growing lab dataset. The experiment covered one region, small pilot workloads, and the lab database tiers. MongoDB tier limits and public edge latency were outside the measurements.

### Sydney webhook stress ceiling

| Offered per minute | Accepted | HTTP 429 |
| ---: | ---: | ---: |
| 60 | 60 | 0 |
| 120 | 120 | 0 |
| 180 | 120 | 60 |

The highest passing step was **120/min per source IP**. The 180/min step breached the error threshold with 33.3% HTTP 429 responses. The busiest minute was 05:25 UTC. Maximum sampled CPU was 12.92% for Order API, 18.97% for Tracking Service, 10.01% for Carrier Mock and 3.89% for RDS. SQS reported a maximum of one visible message, one in-flight message and a three-second oldest-message age. The application limiter set the observed ceiling. Keep it at twice the expected peak, with USD 0 in additional infrastructure cost.

### Same-day cleanup

AWS teardown finished on 23 December 2026 at **05:50:30 UTC**. ECS reported zero tasks and services before cluster deletion. All five lab stacks were deleted. The final checks confirmed the CloudFront distribution, ALB, RDS instance and public IPv4 allocation were absent, and the NAT gateway was deleted. The lab's SSM parameter namespace was empty. The USD 5 monthly Budget and its 80% actual-cost email alert passed verification after cleanup.
