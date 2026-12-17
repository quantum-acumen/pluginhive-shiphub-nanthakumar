# Day 40

## ADR 0040 — Deploy ShipHub on ECS with Fargate

**Status** Proposed for Day 41. The repository contains the plan and deployment checks. Approval, accounts, and resources are open.

### Decision

Use Amazon ECS on Linux x86-64 Fargate in one AWS region. Start with one task each for the Order API and frontend, Tracking Service worker, and Carrier Mock. Run schema migrations as a separate one-shot task. Use an HTTPS Application Load Balancer for the public API and frontend, and private DNS for service calls.

ShipHub already ships as two Docker images, uses AWS SQS and S3, and has three long-running processes. ECS gives this workload a service scheduler, task-level IAM and rolling deployment rollback without maintaining Kubernetes control planes or worker nodes. EKS gives teams the Kubernetes API, controllers and Helm ecosystem, and can also use Fargate. Those capabilities have no identified Day 41 dependency. [Amazon ECS concepts](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/Welcome.html) · [ECS deployment failure detection](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-failure-detection.html)

### Service models and vocabulary

| Model | Responsibility split | ShipHub example |
| --- | --- | --- |
| IaaS | Provider supplies infrastructure. The team manages the guest OS and runtime. | EC2 with Docker installed by the team |
| CaaS | The platform schedules containers. The team owns images, configuration, and service behavior. | ECS with Fargate or EKS |
| PaaS | The provider operates the runtime or data platform. The team manages application code or data. | A managed database such as RDS PostgreSQL |
| FaaS | The platform runs functions in response to requests or events. | AWS Lambda for a small event handler |
| SaaS | The provider operates the full application. The team consumes it. | GitHub as the source hosting service |

A **task definition** is the versioned ECS recipe for images, CPU, memory, roles, and health checks. A **task** is a running instance of that recipe. A **service** keeps a desired number of tasks running and replaces failed or outdated tasks. **Fargate** supplies the compute capacity that runs the tasks. [ECS task definitions](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_definitions.html) · [Amazon ECS services](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs_services.html)

### Cost estimate

Illustrative on-demand pricing in **us-east-1**, December 2026, in USD before tax. Budget assumptions are an 8-hour class day, 20 class days per month, or 730 hours for continuous operation. The API uses 0.5 vCPU and 1 GB, the worker and mock each use 0.25 vCPU and 0.5 GB. At $0.04048 per vCPU-hour and $0.004445 per GB-hour, that is **$0.04937 per running hour**. Assume a five-minute migration at 0.25 vCPU and 0.5 GB, about **$0.001 per release**. [Fargate pricing](https://aws.amazon.com/fargate/pricing/)

| Cost item | 8-hour window | 20 × 8 hours | 730 hours |
| --- | ---: | ---: | ---: |
| Three ECS/Fargate tasks | $0.39 | $7.90 | $36.04 |
| Public ALB, 0.25 LCU assumed, and two public IPv4 addresses assumed | $0.28 | $5.52 | $25.19 |
| ECS subtotal | **$0.67** | **$13.42** | **$61.23** |
| EKS standard-support control plane alone | +$0.80 | +$16.00 | +$73.00 |
| Illustrative EKS subtotal with the same workload cost | **$1.47** | **$29.42** | **$134.23** |

The ALB line uses $0.0225 per ALB-hour, $0.008 per LCU-hour, and $0.005 per public IPv4-hour. The EKS comparison holds workload cost equal for planning. EKS pod sizing and overhead may increase compute costs. A retained ALB or EKS cluster bills outside class hours. With only the ECS tasks stopped between classes, use **$7.90 + $25.19 = $33.09 per month** for the tasks plus a continuously allocated ALB and addresses. [Elastic Load Balancing pricing](https://aws.amazon.com/elasticloadbalancing/pricing/) · [VPC pricing](https://aws.amazon.com/vpc/pricing/) · [EKS pricing](https://aws.amazon.com/eks/pricing/)

The subtotal excludes PostgreSQL, MongoDB, Redis, OpenSearch, logs, ECR storage, traffic, and private egress. Budget egress separately. For example, one retained us-east-1 NAT gateway plus its public IPv4 address adds about $36.50 per 730-hour month before data processing. Private endpoints and connectivity to the chosen MongoDB provider need their own estimate. [VPC pricing](https://aws.amazon.com/vpc/pricing/)

### Revisit when

Reopen the decision when ShipHub needs a Kubernetes-only operator or service-mesh policy, joins an existing supported Kubernetes platform, or exhibits sustained demand where a measured EKS or ECS/EC2 estimate beats Fargate after staffing and fixed charges. Size the first Fargate tasks again after observing utilization and worker queue latency.

## Cloud deployment plan

The Day 41 target is ECS on Fargate. Production deployment is opt-in and remains disabled until the open settings have owners and approved values. No AWS resources are required to validate this plan. [Platform ADR and cost](#adr-0040--deploy-shiphub-on-ecs-with-fargate) · [Task definitions](../infra/aws/day-40/task-definitions/) · [GitHub deployment workflow](../.github/workflows/deploy.yml)

### Container and network plan

| Task | Image | CPU / RAM | Listening port | ECS liveness | Runtime permissions |
| --- | --- | --- | --- | --- | --- |
| Order API and built React frontend | App image at the tested commit SHA | 0.5 vCPU / 1 GB | 4000 public app, 4007 private callbacks | 4000 `/health/live` | Send messages and inspect the main tracking queue |
| Tracking Service worker and private document API | Same app image and SHA | 0.25 vCPU / 0.5 GB | 4008 private | 4008 `/health/live` | Receive, acknowledge and inspect the main queue, inspect the DLQ, read/write document objects |
| Carrier Mock | Carrier image at the tested commit SHA | 0.25 vCPU / 0.5 GB | 4010 private | 4010 `/health/live` | No AWS API grants |
| One-shot migration | Same app image and SHA | 0.25 vCPU / 0.5 GB | None | Process exit status | No AWS API grants. Its database logins carry schema/index privileges |

Deploy tasks to private subnets without public IPs. The public HTTPS ALB forwards to API port 4000 and targets `/health/ready`. Use an IP target group and an approved ACM certificate. The browser uses the same origin for static assets, REST, GraphQL and Socket.IO. Cloud Map private DNS names resolve API, Tracking Service and Carrier Mock. Permit 4007 only from the tracking worker, 4008 only from API, 4010 only from API, and 4000 from the ALB and Carrier Mock for signed webhook callbacks. Give the migration task network access to the two PostgreSQL databases and MongoDB. Confirm private DNS, outbound paths for ECR, SSM, CloudWatch, SQS and S3, and TLS connectivity to external database providers before enabling deployment.

Each task has a distinct execution role and task role. The execution role reads only its SSM parameter ARNs, pulls its ECR repository, and writes its log streams. The existing tracking infrastructure supplies the API and worker application roles. The new template supplies empty application roles for Carrier Mock and migration, four execution roles, log groups, and the deploy role. Its deploy role can pass those eight roles to ECS. The IAM template assumes the GitHub OIDC provider already exists and SSM uses its AWS-managed key. For a customer-managed key, add a scoped `kms:Decrypt` grant to the applicable execution role and key policy before rollout. [Tracking roles](../infra/aws/tracking-events.yml) · [IAM and log group template](../infra/aws/day-40/iam-and-logs.cfn.json) · [ECS execution roles](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_execution_IAM_role.html)

### Laptop versus AWS settings

`OPEN` is a decision or value to supply on Day 41. The checked-in settings example names those values explicitly. Store the completed, nonsecret JSON object in the GitHub production environment variable `SHIPHUB_DEPLOY_SETTINGS`. Its network field is a JSON string containing `awsvpcConfiguration` and private subnet/security group IDs. Store secrets as SSM `SecureString` parameters and supply them through task references. The deployment workflow uses OIDC and the scoped deployment role. [Settings template](../infra/aws/day-40/settings.example.json)

| Setting | Laptop or Compose | AWS |
| --- | --- | --- |
| `NODE_ENV`, `LOG_LEVEL` | Development or local Compose settings | `production`, `info` |
| `PORT`, `INTERNAL_API_PORT`, `TRACKING_SERVICE_PORT`, carrier `PORT` | Host mappings may differ | 4000, 4007, 4008, 4010 |
| `HOST`, `INTERNAL_API_HOST`, `TRACKING_SERVICE_HOST` | Host-run internal listener defaults to loopback | `0.0.0.0` in the relevant task, restricted by security groups |
| `CLIENT_ORIGIN` and frontend API URL | Vite dev URL and proxy | `OPEN` public HTTPS ALB DNS name. Image uses browser same-origin requests with no `VITE_API_BASE_URL` override |
| `CARRIER_API_URL`, `TRACKING_SERVICE_INTERNAL_URL`, `ORDER_SERVICE_INTERNAL_URL`, `SHIPHUB_WEBHOOK_URL` | Local ports or Compose hostnames | `OPEN` private DNS. Use the ports above and `/api/v1/webhooks/carriers` for the webhook |
| `RUN_STARTUP_MIGRATIONS`, `RELEASE_SHA` | Startup schema initialization defaults to enabled | `false` in API and worker, tested Git SHA passed to migration task |
| `DATABASE_URL`, `MONGODB_URI` | Local database URIs | `OPEN` at `/shiphub/prod/api/database-url`, `/shiphub/prod/api/mongodb-uri` |
| `TRACKING_DATABASE_URL` | Separate local tracking database | `OPEN` at `/shiphub/prod/tracking/database-url` |
| Migration database credentials | Local database URIs supplied by operator | `OPEN` at `/shiphub/prod/migration/order-database-url`, `/shiphub/prod/migration/tracking-database-url`, `/shiphub/prod/migration/mongodb-uri` |
| `JWT_SECRET`, `ADMIN_PASSWORD`, `USER_ADMIN_API_KEY` | Local-only values | `OPEN` at `/shiphub/prod/api/jwt-secret`, `/shiphub/prod/api/admin-password`, `/shiphub/prod/api/user-admin-api-key` |
| `ADMIN_EMAIL`, `ADMIN_NAME` | Local bootstrap account | Email `OPEN`, name defaults to ShipHub Admin |
| `INTERNAL_EVENT_SECRET`, `CARRIER_MOCK_API_KEY`, `CARRIER_WEBHOOK_SECRET` | Local shared secrets | `OPEN` at `/shiphub/prod/shared/internal-event-secret`, `/shiphub/prod/shared/carrier-mock-api-key`, `/shiphub/prod/shared/carrier-webhook-secret` |
| `REDIS_URL`, `OPENSEARCH_URL` | Optional Redis and OpenSearch containers | `OPEN`. Redis URI at `/shiphub/prod/api/redis-url`. Search uses a private, credential-free URL reachable only from API |
| `PASSWORD_RESET_MAIL_URL`, `PASSWORD_RESET_MAIL_KEY` | Optional relay | `OPEN` and omitted from Day 41 tasks. If enabled, add the key by SSM reference and extend only the API execution role |
| `AWS_REGION`, `TRACKING_QUEUE_URL`, `TRACKING_DLQ_URL`, `TRACKING_DOCUMENTS_BUCKET` | Optional or local test settings | `OPEN` region, distinct queue URLs, private bucket. Day 40 pricing assumes us-east-1 |
| `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | Optional emulator settings | Use the default AWS S3 endpoint and addressing |
| `CARRIER_FAULTS_ENABLED`, `CARRIER_FAULT_ADMIN_KEY` | Faults may be enabled for tests | `false`, omit fault admin key |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Compose can use Jaeger | `OPEN`. Proposed private collector. Omit until approved |
| Tuning and demo delays | Timeouts, pool size, projection delays and queue options may be overridden locally | Keep code defaults initially. Revisit from CloudWatch and queue lag |
| Cluster, service names, account, ECR repositories, role ARNs, migration networking | No AWS resources needed to run the local stack | `OPEN` values required by the settings template |
| GitHub `SHIPHUB_DEPLOY_ENABLED`, `SHIPHUB_DEPLOY_ROLE_ARN` | No local equivalent | Gate off by default. Role ARN `OPEN` until OIDC trust and environment protection are set |

The API and worker reject missing and loopback database addresses in production. The migration task uses the same guard. Missing SSM values prevent ECS from injecting secrets. Database URLs carry credentials, so do not place them in GitHub variables, task environment values, image arguments, or logs.

### Day 41 handoff and release

1. Approve the region and create the VPC topology, private discovery namespace, ECS cluster, target group, ALB, databases, endpoints or egress, and two **immutable-tag** ECR repositories. Deploy the existing tracking resources and planned IAM/logs template after reviewing account-specific permissions. Put the required database and application secrets in SSM. Verify the task security groups and the GitHub production environment's main-only rule.
2. Set GitHub's nonsecret settings and the deploy role ARN. Keep the release gate disabled during setup. Render the initial definitions with the same settings and an actual main SHA using `node infra/aws/day-40/plan.mjs render <output-directory>` with `DEPLOY_SETTINGS` and `IMAGE_SHA` set. Register the API, tracking, and carrier definitions and create their rolling ECS services at **desired count zero**. Attach the API ALB target group on port 4000, register all three internal names, and set the service networking. Registering task definitions and zero-count services prepares the services for the first release without pulling nonexistent images.
3. Enable the repository variable `SHIPHUB_DEPLOY_ENABLED=true` after setup and trigger CI on a push to main. A successful main push CI run launches the deployment for its exact SHA. Superseded SHAs are skipped when the job checks main. GitHub OIDC exchanges a job identity for temporary AWS credentials. The release builds the app and carrier images once each, reuses an existing immutable SHA tag on rerun, and registers the four task definitions. [GitHub OIDC for AWS](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws)
4. The release starts one migration task and waits for exit zero before changing the services. A PostgreSQL advisory lock and per-SHA ledger let a retry skip completed migrations. Partial failures retry idempotent schema/index setup. Release schema changes must be backward compatible across both revisions. Runtime DB identities need ongoing application privileges. Use migration identities for DDL and set grants/default privileges for database objects they create.
5. The release rolls out Carrier Mock, API, then worker. It verifies the expected task definition and desired running count after each ECS stability check. A failed deployment triggers the ECS circuit breaker and the script restores attempted services in reverse order. For the first release, the fallback is the original zero-task state. Review ECS events and the migration log group if a rollback needs operator attention. Schema rollback requires a separate, reviewed migration. [ECS rollback behavior](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-circuit-breaker.html)
6. Smoke-test public HTTPS and readiness, admin/seller login, order and carrier quote flows, a test label, worker queue consumption, and the resulting document. Confirm that the private callback and document ports are reachable only from their callers. Start with one steady-state API task. Before scaling, test Socket.IO load-balancer affinity and cross-task event delivery.

### Telemetry

| Signal | Day 41 routing and operational check |
| --- | --- |
| Structured stdout/stderr | `awslogs` forwards to `/ecs/shiphub/api`, `/ecs/shiphub/tracking`, `/ecs/shiphub/carrier`, and `/ecs/shiphub/migration`. Retain service logs 14 days and migration logs 30 days. Use correlation IDs and task streams to trace operations. |
| Built-in AWS metrics | ECS service CPU and memory utilization are available automatically for Fargate services. Start monitoring ALB healthy hosts, target 5xx and latency, and SQS visible messages, oldest-message age and DLQ depth. Container Insights, dashboards and alarms may incur charges. |
| Application metrics | **OPEN.** Use an approved private ADOT collector to scrape the API and worker `/metrics`. Decide on CloudWatch EMF versus Managed Prometheus before enabling exports. Measure series cardinality and set a retention budget. |
| Traces | **OPEN.** Route existing OTLP traces from API and tracking to the private collector, then use AWS X-Ray with a collector-specific IAM role and an explicit sampling policy. |

[Amazon ECS CloudWatch metrics](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/cloudwatch-metrics.html) · [IAM and log group template](../infra/aws/day-40/iam-and-logs.cfn.json)

### Open decisions

Owners are proposed roles. Target date assumes the next class day is 2026-12-17.

| Decision | Recommendation | Proposed owner | Decision date |
| --- | --- | --- | --- |
| AWS region, account, budget, and duty cycle | Use us-east-1 if approved and keep a single task per runtime initially. Confirm full data, egress, and idle costs. | Platform lead | 2026-12-17 |
| Private network, names, certificate and egress | Two private task subnets, Cloud Map, public HTTPS ALB, approved endpoints or NAT. Confirm private MongoDB reachability. | Cloud networking owner | 2026-12-17 |
| Database providers and credentials | RDS PostgreSQL for two logical databases, managed MongoDB with TLS, separate migration identities, network-isolated Redis and supported private search. | Database owner | 2026-12-17 |
| OIDC trust, GitHub reviewers, and SSM keys | Main-only production environment, protected workflow changes, scoped deploy role, and dedicated SSM secrets. | Security owner | 2026-12-17 |
| Metrics, traces, and alarms | Add a private collector after budgets and sampling are reviewed. Route deployment failures and DLQ alarms to the operator. | Observability owner | 2026-12-17 |
| Password reset relay | Leave mail delivery disabled for the Day 41 class environment pending provider and data handling approval. | Application owner | 2026-12-17 |

## PR description

### Summary

Propose ECS on Fargate for ShipHub. The API/frontend, tracking worker, carrier mock, and one-shot migration each have a SHA-tagged task definition, a separate execution and application role, named SSM references, and a CloudWatch log group. Deployment is gated on successful main-branch CI and uses GitHub OIDC, migration-before-rollout, and verified rollback.

### Review evidence

| Requirement | Evidence |
| --- | --- |
| Platform choice and estimate | [ADR 0040](#adr-0040--deploy-shiphub-on-ecs-with-fargate) estimates $0.67 for an eight-hour class day and $61.23 for continuous monthly ECS compute and public ingress, before databases, network egress and telemetry. |
| Roles, secrets, ports and liveness | [API task definition](../infra/aws/day-40/task-definitions/api.json) has separate role references, SSM paths, a full-SHA image placeholder, ports 4000 and 4007, and the 4000 liveness probe. [IAM and log group policy](../infra/aws/day-40/iam-and-logs.cfn.json) scopes secret reads to those names. |
| Settings, telemetry, and owners | [Day 40 handoff](#day-41-handoff-and-release) has the laptop/AWS settings table, routing, retention, Day 41 steps, and open decisions with proposed owners and dates. |
| CI trigger and offline tests | [Deployment workflow](../.github/workflows/deploy.yml) waits for successful push CI on main. [CI verification](../.github/workflows/ci.yml) runs the plan and rollout checks without AWS credentials. |

### Local results

```text
$ node infra/aws/day-40/plan.mjs check
Day 40 offline check passed for API, tracking worker, carrier mock and migration.
Verified immutable images, distinct IAM roles, SSM references, port/probe wiring and production database guards.

$ bash infra/aws/day-40/test-rollout.sh
Mock deployment passed: migration gates rollout, and a failed revision restores previous services in reverse order.

PostgreSQL schema validation passed for fresh and legacy databases.
Jest: 17 suites, 115 tests passed.
Carrier Mock: 37 tests passed.
Production frontend build, server lint and frontend lint passed.
One-shot migration applied once and skipped when rerun for the same SHA.
Local frontend, API readiness, and Carrier Mock liveness passed with startup migrations disabled.
```

The verification used disposable localhost databases, with real AWS delivery disabled. Day 41 needs GitHub-hosted CI on the submitted commit and a review of the account-specific settings. Cloud resources and deployment enablement are outside this submission.
