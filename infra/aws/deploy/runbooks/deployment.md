# ShipHub ECS Fargate deployment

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
| AWS runtime | `shiphup-web-application-runtime` reached `CREATE_COMPLETE`. CloudWatch has the four Day 41 groups with 14-day retention for the services and 30-day retention for migration. No task log streams have been written yet. |
| AWS release images | ECR has both immutable `linux/amd64` images tagged `7e928f1458cc80cd039ceff4fa2e59b59304cd07`. The application and carrier builds and pushes took 26 seconds each. Release reuses these tags. |
| AWS task definitions | Revision 2 of `shiphub-day41-api`, `shiphub-day41-carrier`, `shiphub-day41-tracking`, and `shiphub-day41-migration` is registered with `FARGATE` and `X86_64`. |
| First AWS migration attempt | ECS reported `EssentialContainerExited` and exit code `1`. In CloudWatch `/ecs/shiphub-day41/migration`, the task logged `Migration failed (EACCES).` The published image gave `/app/certs` mode `0444`, which blocked the non-root user from opening the RDS CA bundle. The Dockerfile fix creates the directory with mode `0755` and keeps the certificate file at mode `0444`. |
| Repaired release images | Built and verified both `linux/amd64` images in ECR at `cf5696d55fca252d041ac17ff53a132e5992201f`. Publishing and verification took 28 seconds. A local container loaded the RDS CA under its default non-root user with `sslmode=verify-full`. |
| Second AWS migration attempt | ECS exited `1`, and CloudWatch stream `ecs/migration/12b46c0906294dde83251f11625c1053` reported `Migration failed (42501).` A read-only Fargate task negotiated RDS TLS 1.3 and found that `labadmin` could create roles and databases but lacked `SET` membership for `shiphub_orders`. The bootstrap now grants `SET` on the two lab roles where needed and revokes public database access as the corresponding owner. A local PostgreSQL 17 test passed with a non-superuser admin and verified idempotency and database ownership. The same Fargate diagnostic reached Atlas over TLS and found the `readWrite` grant did not match the URI database. |
| Live PostgreSQL repair | A Fargate bootstrap repair task exited `0`. Both `shiphub_orders` and `shiphub_tracking` connected with TLS 1.3 and each application role owned its own database. The full migration still requires the Atlas role for `shiphub_day41`. |
| Intentional TLS failure | `lab.sh failure` used an in-memory `sslmode=disable` override. After 55 seconds the Fargate task reported `EssentialContainerExited` and exit code `1`. CloudWatch `/ecs/shiphub-day41/migration` recorded `DATABASE_URL must use PostgreSQL TLS with certificate and hostname verification (sslmode=verify-full) in production.` This confirmed that production configuration rejects the disabled TLS mode before connecting. |
| TLS recovery check | A fresh Fargate task used the unchanged SSM settings and established TLS 1.3 for both `DATABASE_URL` and `TRACKING_DATABASE_URL`. The read-only task exited `0` in 48 seconds. |
| Earlier AWS deployment | The foundation, runtime, and events stacks were created with private encrypted RDS, an internal ALB, a NAT gateway, and CloudFront ingress. Readiness returned HTTP 503 with no registered ALB targets. Both tested internal paths returned HTTP 404. ECS had zero services. |
| AWS journey and metrics | The verification release captured the live service rollout, full journey and CloudWatch metrics below. The USD 5 budget and estimated rate are documented below. |
| Original AWS lab teardown | Completed in `ap-southeast-2` on 20 December 2026. The first run began at 10:34:43 UTC. After refreshing the AWS session, `lab.sh destroy` finished its exact-resource checks at 10:52:19 UTC with exit code 0. ECS had zero tasks and services. The events, runtime and foundation stacks were deleted, and the lab SSM namespace was empty. |

The Day 41 lab reuses the Day 40 task definitions and tracking resources. It uses private Fargate networking across two availability zones, one NAT gateway and one encrypted RDS PostgreSQL instance with separate order and tracking databases. The default entry point is the AWS-assigned CloudFront HTTPS hostname with an internal ALB as the VPC origin. Viewer TLS terminates at CloudFront. CloudFront forwards HTTP to the private ALB, and the application health checks use `/health/ready`. The alternative `HOSTING_MODE=alb` serves HTTPS directly from a public ALB with a custom hostname, ACM certificate and Route 53 alias. The lab uses the in-process rate cache and skips optional OpenSearch. API and Tracking Service Compose containers run in production mode with a generated local CA and `sslmode=verify-full` for both PostgreSQL instances. Both databases passed the Compose health checks and rejected a hostname mismatch. The API and worker runtime containers each negotiated TLS 1.3 in production mode. AWS API, worker and migration also require `sslmode=verify-full`. The image downloads the AWS RDS CA bundle during the build and the lab URLs select that bundle with `sslrootcert`. [Day 40 plan](../../../../docs/cloud-deployment.md) · [CloudFront VPC origins](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html) · [RDS PostgreSQL TLS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.SSL.html)

## Review follow-up

### Original lab teardown evidence

| Resource | AWS result after teardown |
| --- | --- |
| CloudFront | `NoSuchDistribution` |
| Application Load Balancer | `LoadBalancerNotFound` |
| RDS PostgreSQL | `DBInstanceNotFound` |
| NAT gateway | `deleted` |
| Public NAT IPv4 | No Elastic IP allocation for the saved address |
| Remaining tag-index entries | NAT gateway and VPC endpoint deleted. ECS cluster inactive with zero services and tasks. |


Tear down the existing Sydney lab before provisioning another release. Run the following from the repository and keep the output with the PR evidence. Use an authenticated `shiphub-admin` session.

```bash
set -o pipefail
export AWS_PROFILE=shiphub-admin AWS_REGION=ap-southeast-2
bash infra/aws/deploy/lab.sh destroy 2>&1 | tee /tmp/shiphub-day41-teardown.log
```

A successful teardown of a previously provisioned lab reports the ALB, RDS and Elastic IP as absent and the NAT gateway as deleted. The script records the UTC verification window. Evidence for the next deployment belongs to a separate lab window. Capture its migration, service counts, target health, database readiness, journey and telemetry before tearing it down again.

For the Atlas repair, apply the specific `readWrite` privilege on database `shiphub_day41` to the database user named by the dedicated MongoDB URI. Use Atlas **Security → Database Access**, edit that user, and add the privilege on `shiphub_day41` across its collections. Keep the URI pointed at `shiphub_day41` and ensure that the new NAT address is in the project's IP access list before running the migration. The release script identifies a logged MongoDB authorization failure without printing the URI. The follow-up connection check authenticated successfully with the deployment credential and confirmed that the user had no `readWrite` role on `shiphub_day41`. The alternate parameter grants `readWrite` on `shiphub`, a separate database. The follow-up Atlas update added `readWrite` on `shiphub_day41` and preserved both existing role grants and the existing cluster scopes. [Atlas database users and specific privileges](https://www.mongodb.com/docs/atlas/security-add-mongodb-users/)

### AWS verification release

Release `e6433a609b0f12cf5360019dd349bdf0415d46c1` ran on 20 December 2026 in `ap-southeast-2` after the Atlas role repair. The deployment credential authenticated to `shiphub_day41` and reported scoped `readWrite`. The migration exited `0` in 63 seconds, and ECS created the services stack.

| Service | Running / desired | Pending | Readiness |
| --- | --- | --- | --- |
| Order API | 1 / 1 | 0 | MongoDB, order PostgreSQL and SQS healthy |
| Tracking Service | 1 / 1 | 0 | Tracking PostgreSQL and SQS healthy |
| Carrier Mock | 1 / 1 | 0 | Private liveness returned HTTP 200 |

All three ECS rollouts reported `COMPLETED`. The ALB target on port 4000 was healthy. Both PostgreSQL connections negotiated TLS 1.3. The public API returned HTTP 404 for the private carrier callback and document paths.

The order journey generated a ParcelPost label, submitted a carrier event that returned HTTP 202, reached `PickedUp` after worker processing, and read the saved label through the document API.

The Logs Insights query ran across `/ecs/shiphub-day41/api`, `/ecs/shiphub-day41/carrier`, and `/ecs/shiphub-day41/tracking`.

```text
fields @timestamp, @log, service, correlationId, eventType, eventId, outcome
| filter correlationId = "74d5533e-c07f-4baa-bb40-629b665c9516"
| sort @timestamp asc
```

| UTC timestamp | Service | Matching outcome |
| --- | --- | --- |
| 11:21:07.820 | Carrier Mock | `webhook_delivered` |
| 11:21:08.528 | Order API | `tracking_applied` |
| 11:21:08.537 | Tracking Service | `processed` for `carrier.tracking-received` |

All ten CloudWatch metric queries returned samples. These are the values for the 60-second datapoint stamped 11:20 UTC.

| Namespace | Resource | Observed metrics |
| --- | --- | --- |
| `AWS/ECS` | Order API | Average CPU 23.72%, memory 7.99% |
| `AWS/ECS` | Tracking Service | Average CPU 7.92%, memory 9.99% |
| `AWS/ECS` | Carrier Mock | Average CPU 4.19%, memory 2.54% |
| `AWS/ApplicationELB` | Application Load Balancer | 13 requests, p95 target response time 2.372 s |
| `AWS/SQS` | Tracking queue | 1 message sent, 1 message deleted |

### Verification lab teardown

The first cleanup pass removed all three ECS services and verified zero active tasks. It stopped during S3 cleanup. Teardown now requests and checks acknowledgements for every version in a deletion batch. The resumed run deleted the events, runtime and foundation stacks and cleared the lab SSM namespace. It exited `0` at **14:47:53 UTC on 20 December 2026** in `ap-southeast-2`.

```text
Verified zero ECS tasks and services before deleting the cluster.
CloudFront distribution absent (NoSuchDistribution).
ALB absent (LoadBalancerNotFound).
RDS instance absent (DBInstanceNotFound).
NAT public IPv4 allocation absent (InvalidAllocationID.NotFound).
Verified NAT gateway deleted and the ALB, RDS instance, and NAT address absent.
Day 41 teardown checks finished at 2026-12-20T14:47:53Z in ap-southeast-2.
```

## Deployment runbook

The foundation stack is `shiphub-lab-foundation` and companion stacks use `shiphub-lab-` followed by their role. If an older `shiphup-web-application` lab is still running, finish its cleanup with the original scripts and state before provisioning this lab.

You can run `bash infra/aws/deploy/lab.sh bootstrap` after verifying the budget to create the initial foundation stack with two empty image repositories and an ECS cluster. This phase leaves hosting disabled. The `foundation` phase enables hosting on the same stack after the full preflight passes.

Use a dedicated MongoDB `SecureString` with TLS enabled and valid certificate verification. Use a MongoDB deployment reachable over the lab NAT and add the lab's NAT IP to its access list if needed. Remove that access rule when the lab ends. Obtain the budget recipient and application admin email before starting. Use the same region, profile and state directory through teardown. The state directory holds release metadata and task definitions with SSM references. Keep it outside the repository.

1. Run the CI checks from [the CI workflow](../../../../.github/workflows/ci.yml) locally, including the isolated PostgreSQL and MongoDB integrations. Check out the tested commit and keep the application image inputs clean. The release builds each missing image from `git archive` with `linux/amd64`. ECR rejects tag overwrites.

2. Save the lab settings once in `.env.deploy` at the repository root. Git ignores this file. The lab, budget, and verification commands load it automatically. Use one `NAME=value` entry per line with unquoted values. The budget applies to account-wide monthly cost.

   ```bash
   # .env.deploy
   AWS_PROFILE=shiphub-admin
   AWS_REGION=ap-southeast-2
   BUDGET_EMAIL=your-budget-email@example.com
   BUDGET_LIMIT_USD=5
   ADMIN_EMAIL=your-admin-email@example.com
   ```

   Verify the account and budget before provisioning. Use the profile named in your file for the standalone AWS CLI command.

   ```bash
   aws sts get-caller-identity --profile shiphub-admin
   bash infra/aws/deploy/budget.sh verify
   ```

3. Before preflight, create a MongoDB SecureString at `/shiphub/lab/mongodb-uri` and a Redis SecureString at `/shiphub-lab/runtime/api/redis-url`. Set `MONGO_PARAMETER_NAME` in `.env.deploy` if you use a different MongoDB parameter path. The Redis service must be reachable by the API tasks. Release creates the shared login key at `/shiphub-lab/runtime/api/login-private-key` when needed, and subsequent API revisions reuse it. For a deployment outside the lab, provide both SecureStrings at `/shiphub/prod/api/redis-url` and `/shiphub/prod/api/login-private-key` and apply the API execution-role policy before releasing. The key must be a 3072-bit RSA private key in PEM format.

   CloudFront assigns the public hostname and supplies the viewer certificate in the default mode. For `HOSTING_MODE=alb`, also set `PUBLIC_HOSTNAME`, `ACM_CERTIFICATE_ARN`, and `HOSTED_ZONE_ID`. Record the UTC start of the billable window and time each phase. If a phase fails, capture the applicable CloudFormation or ECS event and run teardown the same day.

   Preflight and release use the checked-out commit by default. Stay on the same tested commit through release. For a tested working tree with local application changes, set `IMAGE_SHA` from `lab.sh snapshot` before preflight. The default state directory is `/tmp/shiphub-lab-<uid>-<account>-<region>`. If the lab was started with a custom `SHIPHUB_DEPLOY_STATE`, keep using that directory through teardown.

   ```bash
   bash infra/aws/deploy/lab.sh preflight
   ```

   After preflight prints `ShipHub deployment preflight passed.`, start the billable window and run foundation.

   ```bash
   export START_TIME="$(date -u +%FT%TZ)"
   time bash infra/aws/deploy/lab.sh foundation
   ```

   After foundation succeeds, allow its printed MongoDB egress IP as a `/32` at the provider if the provider restricts source IPs. You can also find the address under the foundation stack's `NatAddress` output.

   ```bash
   time bash infra/aws/deploy/lab.sh release
   ```

   Preflight checks AWS and the checkout without provisioning. Preflight and release reject malformed Redis URLs and local-only addresses. Release reuses active task definitions and registers replacements for inactive or missing revisions. It checks Redis authentication and `PING` from a one-off API task in the ECS VPC, then requires a successful migration before applying the services stack. To rerun only the Redis check after task registration, run `bash infra/aws/deploy/lab.sh redis-check`. A recorded successful migration is reused within the same foundation, MongoDB parameter binding and release SHA. ECS circuit breaker and rollback are enabled on all three services. On retry, release waits for an existing services-stack deletion or creation rollback to finish. If a services stack reaches `ROLLBACK_COMPLETE`, release clears it only after verifying its ECS resources were already deleted. Let a full `destroy` finish before starting a new deployment.

4. Capture rollout, target health, public readiness and private readiness. The public check requires a 404 for the internal callback and document paths. The in-VPC probe records the worker’s PostgreSQL and SQS readiness, checks Carrier Mock liveness, and shows the negotiated TLS version for each PostgreSQL connection.

   ```bash
   time bash infra/aws/deploy/lab.sh status
   time bash infra/aws/deploy/lab.sh probe
   ```

5. Run the journey over HTTPS and use a private ECS task to submit the carrier event. Reuse the same ID for the order, label, carrier webhook, API callback and worker. The final check reads the label document through the API and verifies the shipment reached `PickedUp`.

   ```bash
   read -r -p 'Public HTTPS endpoint printed by foundation: ' SHIPHUB_ORIGIN
   export SHIPHUB_ORIGIN
   journey="$(node --env-file-if-exists=.env.deploy infra/aws/deploy/verification/journey.mjs order)"
   correlation="$(jq -er .correlationId <<<"$journey")"
   order="$(jq -er .orderId <<<"$journey")"
   time bash infra/aws/deploy/lab.sh event "$correlation" \
     "$(jq -er .carrierCode <<<"$journey")" "$(jq -er .trackingNumber <<<"$journey")"
   time node --env-file-if-exists=.env.deploy infra/aws/deploy/verification/journey.mjs check "$correlation" "$order"
   time bash infra/aws/deploy/telemetry.sh logs "$correlation"
   time bash infra/aws/deploy/telemetry.sh metrics
   ```

   Logs Insights uses one query across all three log groups. The result must include the API, Carrier Mock webhook delivery and the Tracking Service outcome `processed` for `carrier.tracking-received`. Capture the UTC window and the 60-second datapoints for each ECS service's average CPU and memory utilization (%), ALB request count and p95 target response time (seconds), and SQS messages sent and deleted. If a metric has yet to publish a datapoint, wait for publication and repeat the metrics command before deleting the lab. [ECS metrics](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/available-metrics.html) · [ALB metrics](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-cloudwatch-metrics.html) · [SQS metrics](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-available-cloudwatch-metrics.html)

   To reproduce the correlation check in the CloudWatch console, select the three log groups listed in the verification evidence and rerun that query with the new journey ID and UTC window.

6. Inject the failure and recover. The one-off task applies `sslmode=disable` to an in-memory copy of the URL and invokes production database configuration. Record the actual ECS stop code, exit status and exact CloudWatch log text. A rejected connection mode means production configuration stopped before opening a database connection. The follow-up probe uses the unchanged verified-TLS parameter and should return exit code 0. The live rollout remains available during this isolated check.

   ```bash
   time bash infra/aws/deploy/lab.sh failure
   time bash infra/aws/deploy/lab.sh probe
   time bash infra/aws/deploy/lab.sh status
   ```

7. Save redacted evidence and tear down the same day. Keep the budget. Teardown deletes ECS services, any remaining lab tasks, the logs, the bucket and all its versions, the queues, image repositories, the database and network. It also removes the lab SSM parameters. The inventory verifies the ECS cluster is empty before deletion and checks the exact CloudFront distribution, when present, ALB, RDS instance, NAT and public IPv4 allocation afterward. Keep the account ID, presigned URLs, auth tokens, credentials and database addresses containing credentials out of PR evidence.

   ```bash
   time bash infra/aws/deploy/lab.sh destroy
   date -u +%FT%TZ
   ```

   Capture the elapsed seconds shown by the shell plus the migrations, readiness, Logs Insights, metric and teardown outputs. If a stack fails to delete, resolve the actual stack event and rerun `destroy` in the same account and region. If the supplied MongoDB deployment was provisioned just for this lab, tear it down with its provider.

## Sydney cost worksheet

USD public on-demand rates checked against the AWS Price List for `ap-southeast-2`. This worksheet assumes one task per ECS service, one small Single-AZ PostgreSQL instance, twenty GiB of storage, one NAT public IPv4 address and 0.25 ALB LCU. The default CloudFront mode uses a private ALB.

| Resource | Calculation | USD per hour |
| --- | --- | ---: |
| Three steady-state Fargate tasks | 1 vCPU × 0.04856 + 2 GB × 0.00532 | 0.05920 |
| ALB and assumed LCU | 0.02520 + 0.25 × 0.008 | 0.02720 |
| RDS PostgreSQL `db.t4g.micro` | 1 × 0.025 | 0.02500 |
| RDS gp3 storage | 20 GiB × 0.138 USD per GiB-month ÷ 730 h | 0.00378 |
| NAT gateway | 1 × 0.059 | 0.05900 |
| NAT public IPv4 address | 1 × 0.005 | 0.00500 |
| **Estimated steady-state total before CloudFront usage** | | **0.17918** |

A five-minute migration at 0.25 vCPU and 0.5 GB adds about $0.00123. Other one-offs and overlapping tasks add Fargate usage. Direct ALB mode adds about $0.010/hour for two public ALB addresses. CloudFront requests or data transfer, NAT traffic processing, S3, SQS, ECR storage, CloudWatch and the separate MongoDB provider can add charges. For the measured rate, record the real interval from first billable provisioning to final deletion and divide definitively attributed unblended charges by elapsed hours after the billing data posts. Keep estimates based on observed usage and published rates separate from that billed result. [CloudFront pricing](https://aws.amazon.com/cloudfront/pricing/) · [Fargate pricing](https://aws.amazon.com/fargate/pricing/) · [ELB pricing](https://aws.amazon.com/elasticloadbalancing/pricing/) · [RDS pricing](https://aws.amazon.com/rds/postgresql/pricing/) · [VPC pricing](https://aws.amazon.com/vpc/pricing/)

## Optional Mappls address search

Create a free Mappls World project and use a publishable `mpk_` key with search access. Use a key without website or app restrictions for server-side calls. Store the key as a standard SSM SecureString at `/shiphub-lab/runtime/api/mappls-world-api-key`. The command below reads the already verified key from the root server `.env` and refuses to overwrite a parameter. It does not echo the key.

```bash
node --env-file=.env -e 'process.stdout.write(process.env.MAPPLS_WORLD_API_KEY || "")' | bash infra/aws/deploy/lab.sh configure-mappls
bash infra/aws/deploy/lab.sh release
```

Lab preflight and release automatically discover the SecureString. Set `SHIPHUB_MAPPLS_ENABLED=1` in `.env.deploy` to fail deployment when it is missing. Set `0` for manual entry only. For GitHub’s production task renderer, store the key at `/shiphub/prod/api/mappls-world-api-key` and add its ARN as `MAPPLS_WORLD_API_KEY_PARAMETER_ARN` in `SHIPHUB_DEPLOY_SETTINGS`. The API execution role has scoped `ssm:GetParameters` access. The AWS-managed `aws/ssm` key needs no additional decrypt policy. If an existing customer-managed key is used, grant the API execution role `kms:Decrypt` for that key and permit it in the key policy. Rotate by writing a new SecureString version and rolling the API tasks. [ECS execution role permissions](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_execution_IAM_role.html)

With the correct `AWS_PROFILE` and `AWS_REGION` selected, confirm the parameter type, the running API revision, and the secret ARN attached to its container. These commands return metadata only.

```bash
aws ssm describe-parameters --parameter-filters 'Key=Name,Option=Equals,Values=/shiphub-lab/runtime/api/mappls-world-api-key' --query 'Parameters[].{Type:Type,KeyId:KeyId,Version:Version}'
aws ecs describe-services --cluster "$ECS_CLUSTER" --services shiphub-lab-api --query 'services[0].{TaskDefinition:taskDefinition,Running:runningCount,Desired:desiredCount}'
aws ecs describe-task-definition --task-definition "$API_TASK_DEFINITION" --query 'taskDefinition.containerDefinitions[?name==`api`].secrets[?name==`MAPPLS_WORLD_API_KEY`]'
```

For an authenticated live check through CloudFront and the ALB, export `SHIPHUB_ORIGIN` as the lab HTTPS origin and set `ADMIN_EMAIL` and the lab AWS profile and region. The smoke test creates two synthetic drafts, verifies both Admin and Seller address lookups and the saved fields, deletes the drafts, and disables the synthetic seller.

```bash
node infra/aws/deploy/verification/journey.mjs mappls
```

An authenticated `503 ADDRESS_SEARCH_NOT_CONFIGURED` indicates the running API lacks the key binding. For `ADDRESS_SEARCH_KEY_REJECTED`, check the Mappls project’s key type and search access. For `ADDRESS_SEARCH_LIMITED`, compare the ShipHub counters with the project console. For `ADDRESS_SEARCH_UNAVAILABLE`, check the API subnet’s NAT route, VPC DNS, and outbound TCP 443 to `api.mappls.world`. The existing metrics include `shiphub_mappls_requests_total` by outcome, `shiphub_mappls_rejected_total`, request duration and `shiphub_mappls_monthly_usage_ratio`. Users can still enter addresses manually on an outage or quota failure.
