# Day 41 ECS on Fargate

## Recorded evidence

| Check | Result |
| --- | --- |
| AWS Budget | Verified `shiphub-day41-monthly`, a USD 5 monthly cost budget with an actual-cost email alert above 80%. The CLI took 8 seconds to create and verify it. |
| AWS template validation | CloudFormation accepted the foundation, event resources, generated runtime IAM and logs, and ECS services templates in `ap-southeast-2`. |
| Offline release | The Day 40 task plan and simulated rollout passed. The simulated rollout checks that a failed migration prevents rollout and that a failed revision restores prior services. Day 41 task bindings passed against the generated execution-role policies. |
| Local CI reproduction | Node 22.23.5 passed lint, the frontend build, schema validation, 141 Jest tests and 38 carrier tests. GitHub Actions needs a pushed revision to run these changes. |
| Local Compose | API readiness reported PostgreSQL and MongoDB healthy. The frontend returned the ShipHub page, the carrier returned HTTP 200 for liveness, and PostgreSQL, MongoDB and Redis were healthy. The isolated smoke test had cloud queue calls disabled. |
| Local PostgreSQL TLS | A first migration applied and a rerun reported it was already applied. Both application logins negotiated TLS 1.3 and refused a certificate hostname mismatch. The production configuration tests also reject plaintext and weak TLS modes. |
| AWS bootstrap | `shiphup-web-application` reached `CREATE_COMPLETE` in 35 seconds in Sydney. Its two empty ECR repositories and ECS cluster are active. ECS reported zero services and zero running tasks. |
| Live AWS deployment | Hosting is pending. The account had no issued ACM certificate or public hosted zone for the HTTPS endpoint and no matching ShipHub MongoDB SecureString in Sydney. |
| AWS journey, metrics, injected failure and measured cost | Pending a live run. There are no task or target health records, CloudWatch baseline datapoints, failure logs or billable resource hours for this lab run. |
| AWS teardown | Before bootstrap, the Day 41 CloudFormation and tagged resource inventories were empty. Teardown of the live lab is pending. The budget remains available for the live run. |

The Day 41 lab reuses the Day 40 task definitions and tracking resources. It uses private Fargate networking across two availability zones, one NAT gateway, a public HTTPS ALB and one encrypted RDS PostgreSQL instance with separate order and tracking databases. The dedicated MongoDB database and ACM certificate are supplied by the operator. The lab uses the in-process rate cache and skips optional OpenSearch. API and Tracking Service Compose containers run in development mode against their local PostgreSQL instances. Production API, worker and migration require `sslmode=verify-full`. The image downloads the AWS RDS CA bundle during the build and the lab URLs select that bundle with `sslrootcert`. [Day 40 plan](../../../docs/day40.md) · [RDS PostgreSQL TLS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.SSL.html)

## Deployment runbook

In CloudFormation, look for the foundation stack `shiphup-web-application` and the companion stacks with `-events`, `-runtime`, and `-services` suffixes. The Day 41 ECS and CloudWatch resource names still use the `shiphub-day41` prefix.

You can run `bash infra/aws/deploy/lab.sh bootstrap` after verifying the budget to create the initial foundation stack with two empty image repositories and an ECS cluster. This phase leaves hosting disabled. The `foundation` phase enables hosting on the same stack after the full preflight passes.

Use a fresh lab hostname in a public Route 53 zone, an issued ACM certificate in the selected region that covers that hostname, and a dedicated MongoDB `SecureString` with TLS enabled and valid certificate verification. Use a MongoDB deployment reachable over the lab NAT and add the lab's NAT IP to its access list if needed. Remove that access rule when the lab ends. Obtain the budget recipient and application admin email before starting. Use the same region, profile and state directory through teardown. The state directory holds release metadata and task definitions with SSM references. Keep it outside the repository.

1. Run the CI checks from [the CI workflow](../../../.github/workflows/ci.yml) locally, including the isolated PostgreSQL and MongoDB integrations. Start with a clean checkout of the tested commit. The release builds each missing image from `git archive` with `linux/amd64`. ECR rejects tag overwrites.

2. Create and verify the budget before provisioning. The budget applies to account-wide monthly cost.

   ```bash
   export AWS_PROFILE=shiphub-admin AWS_REGION=ap-southeast-2
   export BUDGET_EMAIL="$(git config user.email)" BUDGET_LIMIT_USD=5
   time bash infra/aws/deploy/budget.sh create
   ```

3. Set `PUBLIC_HOSTNAME`, `ACM_CERTIFICATE_ARN`, `HOSTED_ZONE_ID`, `MONGO_PARAMETER_NAME` and `ADMIN_EMAIL`. These are references and configuration. The lab generates credentials in Parameter Store. Record the UTC start of the billable window and time each phase. If a phase fails, capture the applicable CloudFormation or ECS event and run teardown the same day.

   ```bash
   export IMAGE_SHA="$(git rev-parse HEAD)"
   bash infra/aws/deploy/lab.sh preflight
   export START_TIME="$(date -u +%FT%TZ)"
   time bash infra/aws/deploy/lab.sh foundation
   time bash infra/aws/deploy/lab.sh release
   ```

   Preflight checks AWS and the checkout without provisioning. Foundation repeats these checks before creating resources and prints the address used for MongoDB egress. Allow it at the provider before running the release if the provider restricts source IPs. Release reruns the offline plan checks, registers the four definitions, waits for the one-off migration to stop, and requires exit code 0 before applying the services stack. A recorded successful migration is reused for the SHA. ECS circuit breaker and rollback are enabled on all three services.

4. Capture rollout, target health, public readiness and private readiness. The public check requires a 404 for the internal callback and document paths. The in-VPC probe records the worker's PostgreSQL and SQS readiness and shows the negotiated TLS version for each PostgreSQL connection.

   ```bash
   time bash infra/aws/deploy/lab.sh status
   time bash infra/aws/deploy/lab.sh probe
   ```

5. Run the journey over HTTPS and use a private ECS task to submit the carrier event. Reuse the same ID for the order, label, carrier webhook, API callback and worker. The final check reads the label document through the API and verifies the shipment reached `PickedUp`.

   ```bash
   export SHIPHUB_ORIGIN="https://$PUBLIC_HOSTNAME"
   journey="$(node infra/aws/deploy/journey.mjs order)"
   correlation="$(jq -er .correlationId <<<"$journey")"
   order="$(jq -er .orderId <<<"$journey")"
   time bash infra/aws/deploy/lab.sh event "$correlation" \
     "$(jq -er .carrierCode <<<"$journey")" "$(jq -er .trackingNumber <<<"$journey")"
   time node infra/aws/deploy/journey.mjs check "$correlation" "$order"
   time bash infra/aws/deploy/telemetry.sh logs "$correlation"
   time bash infra/aws/deploy/telemetry.sh metrics
   ```

   Logs Insights uses one query across all three log groups. The result must include the API, Carrier Mock webhook delivery and the Tracking Service outcome `processed` for `carrier.tracking-received`. Capture the UTC window and the 60-second datapoints for each ECS service's average CPU and memory utilization (%), ALB request count and p95 target response time (seconds), and SQS messages sent and deleted. If a metric has yet to publish a datapoint, wait for publication and repeat the metrics command before deleting the lab. [ECS metrics](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/available-metrics.html) · [ALB metrics](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-cloudwatch-metrics.html) · [SQS metrics](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-available-cloudwatch-metrics.html)

6. Inject the failure and recover. The one-off task applies `sslmode=disable` to an in-memory copy of the URL and invokes production database configuration. Record the actual ECS stop code, exit status and exact CloudWatch log text. A rejected connection mode means production configuration stopped before opening a database connection. The follow-up probe uses the unchanged verified-TLS parameter and should return exit code 0. The live rollout remains available during this isolated check.

   ```bash
   time bash infra/aws/deploy/lab.sh failure
   time bash infra/aws/deploy/lab.sh probe
   time bash infra/aws/deploy/lab.sh status
   ```

7. Save redacted evidence and tear down the same day. Keep the budget. Teardown deletes ECS services, any remaining lab tasks, the logs, the bucket and all its versions, the queues, image repositories, the database and network. It also removes the lab SSM parameters. The inventory verifies the ECS cluster is empty before deletion and checks the exact ALB, RDS instance, NAT and public IPv4 allocation afterward. A deleted ALB releases its AWS-managed public addresses. Keep the account ID, presigned URLs, auth tokens, credentials and database addresses containing credentials out of PR evidence.

   ```bash
   time bash infra/aws/deploy/lab.sh destroy
   date -u +%FT%TZ
   ```

   Capture the elapsed seconds shown by the shell plus the migrations, readiness, Logs Insights, metric and teardown outputs. If a stack fails to delete, resolve the actual stack event and rerun `destroy` in the same account and region. If the supplied MongoDB deployment was provisioned just for this lab, tear it down with its provider.

## Sydney cost worksheet

USD public on-demand rates checked against the AWS Price List for `ap-southeast-2`. This assumes one task per ECS service, one small Single-AZ PostgreSQL instance, twenty GiB of storage, two public ALB IPv4 addresses, one NAT public IPv4 address and 0.25 ALB LCU.

| Resource | Calculation | USD per hour |
| --- | --- | ---: |
| Three steady-state Fargate tasks | 1 vCPU × 0.04856 + 2 GB × 0.00532 | 0.05920 |
| ALB and assumed LCU | 0.02520 + 0.25 × 0.008 | 0.02720 |
| RDS PostgreSQL `db.t4g.micro` | 1 × 0.025 | 0.02500 |
| RDS gp3 storage | 20 GiB × 0.138 USD per GiB-month ÷ 730 h | 0.00378 |
| NAT gateway | 1 × 0.059 | 0.05900 |
| Public IPv4 addresses | 3 × 0.005 | 0.01500 |
| **Estimated steady-state total** | | **0.18918** |

A five-minute migration at 0.25 vCPU and 0.5 GB adds about $0.00123. Other one-offs and overlapping tasks add Fargate usage. Data transfer, NAT traffic processing, S3, SQS, ECR storage, CloudWatch and the separate MongoDB provider can add charges. For the measured rate, record the real interval from first billable provisioning to final deletion and divide definitively attributed unblended charges by elapsed hours after the billing data posts. Keep estimates based on observed usage and published rates separate from that billed result. [Fargate pricing](https://aws.amazon.com/fargate/pricing/) · [ELB pricing](https://aws.amazon.com/elasticloadbalancing/pricing/) · [RDS pricing](https://aws.amazon.com/rds/postgresql/pricing/) · [VPC pricing](https://aws.amazon.com/vpc/pricing/)
