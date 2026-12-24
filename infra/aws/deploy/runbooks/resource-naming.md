# ShipHub resource naming and migration

Use **ShipHub** in prose and `shiphub-<environment>-<component>` for new resource names that support them. Use `local` for isolated tooling, `lab` for disposable AWS tests, and `dev`, `staging` or `prod` for persistent deployment environments. Preserve generated physical IDs and stable CloudFormation logical IDs. Use descriptive Name tags for networking resources that have no renameable identifier.

## Deploy a fresh lab

```bash
export SHIPHUB_DEPLOY_STATE="$(mktemp -d /tmp/shiphub-lab.XXXXXX)"
```

Set these before taking the release snapshot or running preflight. Use the same state directory for deployment, verification, load tests, and teardown. The deployment uses `shiphub-lab-*` for stacks and ECS, `shiphub-lab.internal` for private DNS, `/shiphub-lab/runtime` for task secrets, and `ShipHub/Lab` for telemetry. The source MongoDB parameter can be `/shiphub/lab/mongodb-uri`. Use the original scripts and state to clean up any still-running lab that uses the former names.

Budget verification checks `shiphub-budget-monthly` first and falls back to the existing `shiphub-day41-monthly` only if the first Budget is absent. Set `SHIPHUB_BUDGET_NAME` to verify a specific Budget. The persistent alarm dimensions still use the existing SQS queue names.

## Repository changes

| Previous | Current |
| --- | --- |
| `DAY41_STATE`, `DAY41_TASK_MONGO_PARAMETER` | `SHIPHUB_DEPLOY_STATE`, `SHIPHUB_TASK_MONGO_PARAMETER`. Set these names in the current scripts. |
| `releases/<generation>/day42/<binding>/<sha>` | New release state uses `observability` in place of `day42`. Old caches are retained as historical state. |
| `day42-<uuid>` synthetic verification | `verification-<uuid>`. Both formats still feed the same delivery metric. |
| `day43` Compose profile and `shiphub-day43-*` local emulator fixtures | `performance` profile and `shiphub-local-performance-*` fixtures. Use a fresh Compose project for smoke tests. |
| `day43-k6-*` image tags and `shiphub-day43-k6` task family | `performance-k6-*` tags and `shiphub-lab-performance-k6` for new one-off runner registrations. Publish the runner before using it. |
| `docs/day40.md` and deployment runbooks `day41.md` through `day44.md` | [Cloud deployment](../../../../docs/cloud-deployment.md), [deployment](deployment.md), [verification](deployment-verification.md), [performance testing](performance-testing.md), and [operations evidence](operations-evidence.md). |

Historical outputs retain their original names, run IDs, timestamps, and results. Historical records keep the cloud names used at the time. Application URLs, database identifiers, Redis keys, GraphQL operations, Socket.IO events, and metric names keep their existing contracts.

## AWS inventory and proposed names

The read-only Sydney inventory on 2026-12-24 found no active CloudFormation stacks, ECS clusters or active ShipHub task families, ECR repositories, EC2 instances, NAT gateways, load balancers, target groups, RDS instances or CloudFront distributions in scope. Only the default VPC was listed. The existing USD 5 monthly Budget and its 80% actual-cost email alert were verified. The standalone resources below require an ownership and dependency review before any migration. Bucket names that contain personal identifiers are redacted.

| Existing or configured identity | Current lab name or proposed migration name | Dependencies and change |
| --- | --- | --- |
| `shiphup-web-application` and its `-events`, `-runtime`, `-services`, `-observability` stacks | `shiphub-lab-foundation`, `shiphub-lab-events`, `shiphub-lab-runtime`, `shiphub-lab-services`, `shiphub-lab-observability` | Use new stack identities. Change deploy, verification, rollback, ownership tags, and teardown together. Review generated names and stack outputs. |
| `shiphub-day41-{api,tracking,carrier,migration}` and `*.shiphub-day41.internal` | `shiphub-lab-{api,tracking,carrier,migration}` and `*.shiphub-lab.internal` | Register new ECS task families and create new services/namespace. Update private clients, health probes, and metric dimensions. Review generated cluster and ECR identities. If migrating ECR, copy and verify referenced image digests before switching task definitions. |
| `shiphub-day41-alb` and stack-generated ALB, targets and RDS identifiers | `shiphub-lab-origin`, `shiphub-lab-alb`, `shiphub-lab-api-targets`, `shiphub-lab-postgres` | Review replacement and interruption per CloudFormation property. ALB/target changes affect DNS, listeners, CloudFront and alarms. Restore and validate a database snapshot before redirecting any production clients. Keep the public domain and database names stable. |
| Generated VPC, subnet, security group and NAT identities | Name tags such as `shiphub-lab-vpc`, `shiphub-lab-private-a`, `shiphub-lab-api-sg`, `shiphub-lab-nat` | Tag in place where supported. A new stack may create a separate network. Review routes, S3 endpoint access, security groups, and the MongoDB egress allowlist. Place no ShipHub ownership tags on the default VPC. |
| `shiphup-s3-bucket-flow`, `shiphub-documents-[redacted]` and configured `shiphub-day41-<account>-<region>` | `shiphub-lab-<purpose>-<account>-<region>` after ownership confirmation | A new bucket needs object and version migration, encryption, lifecycle, IAM policy and document URL review. Confirm the application can read old labels and manifests before cutover. |
| `shiphup-tracking-event` and `-dlq`, `shiphub-day43-events`, `shiphub-day43-dlq`, and `should-not-work` | `shiphub-lab-tracking-queue` and `shiphub-lab-tracking-dlq` for the confirmed lab pair | Queue names require new queues. Inspect producers, consumers, queue policies, backlog including in-flight/delayed work, DLQ and alarms. Drain or transfer with replay and deduplication checks. Leave unowned queues out of the migration. |
| `/ecs/shiphub-day41/*`, `ShipHub/Day42`, `ShipHub-Day42-ap-southeast-2`, two persistent `ShipHub-Tracking*` alarms | `/ecs/shiphub-lab/*`, `ShipHub/Lab`, `ShipHub-Lab-ap-southeast-2`, `shiphub-lab-<signal>` | New log groups, metric series, dashboards and alarms need coordinated collector, IAM, verifier and runbook updates. Retain old logs and metric history. The persistent alarms keep their existing names and are managed by the separate [persistent alarm stack](../cloudformation/persistent-alarms.yml). Review action delivery before any later rename. |
| Stack-generated IAM roles, `ShipHubTelemetry`, and standalone `ShipHubSQSDeveloperAccess` | Environment-qualified IAM names only if needed, with an identifiable `otel-collector` container for new deployments | Keep generated roles and existing permissions by default. Review the standalone policy’s attachments before migration. Role replacement affects trust, pass-role access and running tasks. Update any collector container references and verify X-Ray/EMF on new task revisions. |
| `/shiphub/day41/mongodb-uri` and `/shiphub-day41/prod/...` | `/shiphub/lab/<component>/<parameter>` | Create replacement SecureString parameters with the approved key. Coordinate IAM, task references and rotation. Record names and version metadata only. |
| CloudFront and configured origin | `ShipHub lab` description and `shiphub-lab-origin` origin ID | Preserve distribution IDs and public domains when possible. Verify cache behaviors, origin policy and certificate references before switching. |
| `shiphub-day41-monthly` | Keep the existing Budget. Reserve `shiphub-lab-monthly` if a separately approved successor is required. | Confirm alert delivery and cost coverage before retiring any existing Budget. |

## Cutover and rollback

1. Confirm resource ownership and integrations in the target account. Record stack outputs, current ECS revisions, image digests, queue backlog, notification routes, and SSM names and versions. Agree on the change window, recovery objectives, and temporary parallel AWS costs.
2. Review each CloudFormation change set for replacement, interruption, and deletion. For an approved parallel deployment, snapshot or export data and verify restore, preserve object versions and logs, and provision the new environment with the same scoped access. [AWS update behavior](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-update-behaviors.html)
3. Validate private and public readiness, the delivery journey, observability and ALARM/OK actions. Pause writes where necessary to synchronize databases, drain queues, and check replay before switching traffic. Keep the previous routes, policies and data sources available throughout the observation window.
4. Roll back by restoring the previous routes, ECS revisions and queue consumers. Reconcile writes or messages accepted after cutover before resuming traffic on the previous environment. Obtain approval before retiring resources and verify the Budget again.
5. To roll back the repository naming changes alone, restore the previous code and environment variable names. If the previous verifier needs a newly created release cache, keep a private copy of the `observability` cache under the previous `day42` path. Keep the original Compose project and volumes available if its local fixture state is still needed.
