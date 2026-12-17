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

**Open** means the AWS value has yet to be supplied or approved. The deployment settings template uses the literal `OPEN` for those values. Fixed AWS values in the table come from the task definitions or application defaults. Store completed nonsecret settings in the GitHub production environment variable `SHIPHUB_DEPLOY_SETTINGS`. Each SSM path below is a parameter name. Store secrets as Parameter Store `SecureString` parameters and inject them through ECS task secret references. [Laptop examples](../.env.example) · [Frontend examples](../client/.env.example) · [Compose](../docker-compose.yml) · [AWS settings template](../infra/aws/day-40/settings.example.json) · [Task definitions](../infra/aws/day-40/task-definitions/)

| Setting | Laptop (host-run or Docker Compose) | AWS (ECS on Fargate) |
| --- | --- | --- |
| `NODE_ENV`, `LOG_LEVEL`, `COMPOSE_LOG_LEVEL` | Host-run defaults to `development` and `debug`. Compose runs with `NODE_ENV=production` and `COMPOSE_LOG_LEVEL` defaults to `info`. | `production` and `info` in the task definitions. The Compose override has no ECS equivalent. |
| `PORT`, `API_PORT`, `API_CONTAINER_PORT`, `INTERNAL_API_PORT` | API defaults to port 4000 and internal callbacks to 4007. Compose publishes the API using the local host and container port settings. | Task ports 4000 for app traffic and 4007 for private callbacks. Public HTTPS is provided by the ALB. |
| `TRACKING_SERVICE_PORT`, Carrier Mock `PORT`, `CARRIER_MOCK_PORT`, `CARRIER_CONTAINER_PORT` | Tracking defaults to 4008 and Carrier Mock to 4010. Compose publishes both on loopback. | Private task ports 4008 and 4010. Compose host-port settings are local only. |
| `HOST`, `INTERNAL_API_HOST`, `TRACKING_SERVICE_HOST` | Host-run API callbacks default to loopback. The Compose containers bind to `0.0.0.0`. | The relevant containers bind to `0.0.0.0`. Task security groups control access. |
| `CLIENT_ORIGIN` | Vite development origin for host-run. Set the browser's local origin for Compose. | **Open**. Public HTTPS application origin. |
| `VITE_API_BASE_URL`, `API_PROXY_TARGET` | The Vite dev server can proxy to the API on port 4000. An explicit frontend API base is optional. | The built frontend uses the browser's same origin. The Vite dev proxy has no ECS equivalent. |
| `CARRIER_API_URL` | Carrier Mock on local port 4010 or Compose DNS `carrier-mock`. | **Open**. Private carrier endpoint on port 4010. |
| `TRACKING_SERVICE_INTERNAL_URL` | Tracking Service on local port 4008 or Compose DNS `tracking-service`. | **Open**. Private tracking endpoint on port 4008. |
| `ORDER_SERVICE_INTERNAL_URL` | API on local port 4007 or Compose DNS `api`. | **Open**. Private API callback endpoint on port 4007. |
| `SHIPHUB_WEBHOOK_URL` | Local API or Compose DNS `api` with the `/api/v1/webhooks/carriers` path. | **Open**. Private API endpoint on port 4000 with the same webhook path. |
| `RUN_STARTUP_MIGRATIONS`, `IMAGE_SHA`, `RELEASE_SHA` | Service startup initializes schemas by default. Local builds have no tested-release SHA requirement. | API and worker disable startup migrations. Deployment derives `IMAGE_SHA` from successful main CI and passes it as `RELEASE_SHA` to the migration task. |
| API `DATABASE_URL` | Host PostgreSQL or the Compose `postgres` service. | **Open** · SSM `/shiphub/prod/api/database-url`. |
| API `MONGODB_URI` | Host MongoDB or the Compose `mongo` service. | **Open** · SSM `/shiphub/prod/api/mongodb-uri`. |
| Worker `TRACKING_DATABASE_URL` | Separate local PostgreSQL database or the Compose `tracking-postgres` service. | **Open** · SSM `/shiphub/prod/tracking/database-url`. |
| Migration `DATABASE_URL`, `TRACKING_DATABASE_URL`, `MONGODB_URI` | Local startup uses local database connections. | **Open** · SSM `/shiphub/prod/migration/order-database-url`, `/shiphub/prod/migration/tracking-database-url`, and `/shiphub/prod/migration/mongodb-uri`, respectively. |
| `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` | Local Compose database initialization. The password belongs in local configuration. | **Open**. Provision database names and identities with the selected provider. Application and migration connection credentials go in the SSM parameters above. |
| `MONGO_LOCAL_PORT`, `POSTGRES_LOCAL_PORT`, `TRACKING_POSTGRES_LOCAL_PORT`, `OPENSEARCH_LOCAL_PORT` | Local loopback port mappings, including the local Compose override where needed. | Compose host mappings are local only. Private provider endpoints and access rules are **Open**. |
| `REDIS_URL` | Optional host Redis or Compose Redis. | **Open** · SSM `/shiphub/prod/api/redis-url`. |
| `OPENSEARCH_URL` | Optional host search or the local Compose OpenSearch override. | **Open**. Supply a private URL without embedded credentials. |
| `ADMIN_EMAIL`, `ADMIN_NAME` | Local bootstrap account. The name defaults to ShipHub Admin. | Email **Open**. The application uses the same default name. |
| `JWT_SECRET`, `ADMIN_PASSWORD`, `USER_ADMIN_API_KEY` | Supply locally through ignored environment configuration or a supported `_FILE` setting. | **Open** · SSM `/shiphub/prod/api/jwt-secret`, `/shiphub/prod/api/admin-password`, and `/shiphub/prod/api/user-admin-api-key`, respectively. |
| `INTERNAL_EVENT_SECRET`, `CARRIER_MOCK_API_KEY`, `CARRIER_WEBHOOK_SECRET` | Shared across the relevant local processes. | **Open** · SSM `/shiphub/prod/shared/internal-event-secret`, `/shiphub/prod/shared/carrier-mock-api-key`, and `/shiphub/prod/shared/carrier-webhook-secret`, respectively. |
| `PASSWORD_RESET_MAIL_URL`, `PASSWORD_RESET_MAIL_KEY` | Optional local relay. Keep its key in local configuration. | **Open**. Both are omitted from the current task definition. If approved, use SSM `/shiphub/prod/api/password-reset-mail-key` and add an API execution-role grant. This parameter is reserved in the plan and is yet to be provisioned. |
| `AWS_REGION`, `AWS_DEFAULT_REGION`, `AWS_ACCOUNT_ID` | Use the selected development account and region when exercising AWS integrations. The API accepts `AWS_DEFAULT_REGION` as a fallback. | **Open**. The deployment requires an explicit `AWS_REGION` and account ID. The region in the cost estimate is for pricing only. |
| `AWS_PROFILE`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | When local AWS tests are needed, use an authenticated local AWS profile or temporary credentials outside Git. Compose accepts the credential variables when needed. | Omit these variables from task definitions and GitHub configuration. ECS uses task roles and the deploy workflow uses GitHub OIDC. |
| `TRACKING_QUEUE_URL`, `TRACKING_DLQ_URL`, `TRACKING_DOCUMENTS_BUCKET` | Use development resources when running the tracking worker or the full Compose stack. | **Open**. Supply distinct SQS queue URLs and a private S3 bucket. |
| `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | Optional local emulator endpoint and path-style addressing. | SDK S3 endpoint and default addressing. |
| `CARRIER_FAULTS_ENABLED`, `CARRIER_FAULT_ADMIN_KEY` | Optional local fault simulation with a separate admin key kept outside Git. | Fault simulation is `false`. Its admin key is omitted. |
| `CARRIER_TIMEOUT_MS`, `CARRIER_MAX_REQUEST_BYTES`, `PROJECTION_DELAY_MS`, `SEARCH_INDEX_DELAY_MS` | Can be overridden for laptop testing. | The task definitions leave these at application defaults. |
| `MONGO_SERVER_SELECTION_TIMEOUT_MS`, `POSTGRES_CONNECTION_TIMEOUT_MS`, `POSTGRES_POOL_MAX`, `DATABASE_CONNECT_ATTEMPTS`, `DATABASE_RETRY_DELAY_MS` | Can be overridden for local databases. | The task definitions leave these at application defaults. |
| `TRACKING_VISIBILITY_TIMEOUT_SECONDS`, `TRACKING_SIGNED_URL_SECONDS` | Can be overridden for development queues and document links. | The task definitions leave these at application defaults. |
| `OTEL_SERVICE_NAME`, `OTEL_TRACES_EXPORTER`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Compose routes traces to Jaeger. Host runs can choose their own endpoint or disable tracing. | Collector endpoint and export configuration **Open**. The task definitions currently supply no OTLP endpoint. |
| Logs, metrics, dashboards, and alarms | Container logs and the Compose Prometheus, Grafana, and Jaeger services. | CloudWatch log groups and retention are defined in the template. Application metrics destination, dashboards, alarms and trace routing are **Open**. |
| `ECS_CLUSTER`, `API_SERVICE`, `TRACKING_SERVICE`, `CARRIER_SERVICE` | Host processes or Compose services. | **Open**. Supply ECS cluster and service names. |
| `APP_REPOSITORY`, `CARRIER_REPOSITORY` | Images are built locally with Compose. | **Open**. Supply the two ECR repository names. Tags use the tested commit SHA. |
| VPC, subnets, security groups, discovery namespace, ACM certificate, ALB, target group, egress, and `MIGRATION_NETWORK_CONFIGURATION` | Loopback ports and the Compose network. | **Open**. Supply approved resource IDs and private DNS names. The migration setting holds the ECS `awsvpcConfiguration` JSON with private subnets and security groups. |
| `API_EXECUTION_ROLE_ARN`, `API_TASK_ROLE_ARN`, `TRACKING_EXECUTION_ROLE_ARN`, `TRACKING_TASK_ROLE_ARN` | Local processes use development configuration. | **Open**. Supply distinct execution and task role ARNs for the API and worker. |
| `CARRIER_EXECUTION_ROLE_ARN`, `CARRIER_TASK_ROLE_ARN`, `MIGRATION_EXECUTION_ROLE_ARN`, `MIGRATION_TASK_ROLE_ARN` | Local processes use development configuration. | **Open**. Supply distinct role ARNs for Carrier Mock and migrations. |
| GitHub OIDC provider and trust, SSM encryption key | No equivalent for local application startup. | **Open**. Confirm the GitHub repository and production environment trust and the encryption key for SSM parameters before enabling deployment. |
| `SHIPHUB_DEPLOY_SETTINGS`, `DEPLOY_SETTINGS`, `SHIPHUB_DEPLOY_ROLE_ARN`, `SHIPHUB_DEPLOY_ENABLED` | Local runs do not require GitHub deployment variables. The offline renderer accepts nonsecret `DEPLOY_SETTINGS` for testing. | Settings and OIDC role ARN **Open**. GitHub passes `SHIPHUB_DEPLOY_SETTINGS` to the job as `DEPLOY_SETTINGS`. Deployment stays disabled until `SHIPHUB_DEPLOY_ENABLED` is explicitly set to `true`. |

Keep populated `.env` files, AWS credentials, and application secret values outside Git. The tracked `.env.example` files are local setup templates. Keep AWS credential fields empty in those templates. In AWS, supply application secrets through the named SSM parameters and AWS access through IAM roles. Keep database connection strings out of GitHub variables, plain task environment values, build arguments, and logs.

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
| Application metrics | **Open.** Use an approved private ADOT collector to scrape the API and worker `/metrics`. Decide on CloudWatch EMF versus Managed Prometheus before enabling exports. Measure series cardinality and set a retention budget. |
| Traces | **Open.** Route existing OTLP traces from API and tracking to the private collector, then use AWS X-Ray with a collector-specific IAM role and an explicit sampling policy. |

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
| Settings, telemetry, and owners | [Laptop versus AWS settings](#laptop-versus-aws-settings) lists the environment differences. [Day 41 handoff](#day-41-handoff-and-release) describes release steps, with telemetry and open decisions below. |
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
