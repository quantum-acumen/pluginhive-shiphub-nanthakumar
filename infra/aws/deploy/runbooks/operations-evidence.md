# ShipHub operations evidence and peer drill

## Live Sydney evidence

Record actual UTC timestamps and redacted output here. Record changes made outside CloudFormation and their restoration before reporting completion. Schedule the peer drill before provisioning and reserve a same-day teardown window. The peer can submit findings after cleanup.

| Evidence | Status |
| --- | --- |
| Day 42 verification for this lab | Passed all four levels before switching alarm infrastructure. Run `day42-40a3145c-9eee-4dc1-b8ed-fbe9d4f7e3b7` reached Delivered with label, seller notification, logs, trace `1-4f89c541-e64be6ac056ac75920404186`, and matching metrics. |
| ALARM and OK actions | Both actions verified on all three live CloudWatch alarms. SNS reported zero subscribers as requested. |
| Alarms outside this lab | `ShipHub-TrackingDeadLetterQueueAlarm` and `ShipHub-TrackingQueueDepthAlarm` target other queues. Their configuration and ownership were outside the disposable lab scope during this rehearsal. See the follow-up below. |
| API scale-to-zero alarm timing | Passed. The corrected alarm fired after 292 seconds at zero tasks and returned to OK 349 seconds after the restore request. |
| Rollback rehearsal | CloudFormation restored API revision `shiphub-day41-api:9` in 164 seconds. Full Day 42 verification passed after session renewal. |
| Peer drill | The lab owner confirmed that a real peer finished. Attribution, observations, and redacted evidence have been requested. |
| Final teardown | Completed on 24 December in 21 minutes 22 seconds. The lab was retained overnight for the peer, so same-day teardown was missed. |

### Sydney alarm inventory during the original rehearsal

| Observed alarm name | Scope | Matching SNS actions after deployment |
| --- | --- | --- |
| `shiphup-web-application-events-TrackingQueueDepthAlarm-Tz1lULVn8wKe` | Lab main queue | One ALARM and one OK |
| `shiphup-web-application-events-TrackingDeadLetterQueueAlarm-tLduRe74PCMm` | Lab dead-letter queue | One ALARM and one OK |
| `shiphup-web-application-observability-ApiNoHealthyTasks-9WtVz7q7T5nV` | Lab API target group | One ALARM and one OK |
| `ShipHub-TrackingQueueDepthAlarm` | Outside the lab, owner unverified | One existing ALARM action and zero OK actions |
| `ShipHub-TrackingDeadLetterQueueAlarm` | Outside the lab, owner unverified | One existing ALARM action and zero OK actions. It was in ALARM at inventory time. |

## Persistent alarm migration

On 24 December 2026, the approved import brought both existing alarms into the independent Sydney stack `shiphub-persistent-tracking-alarms`. The import used the existing configuration. A separate change set showed `Modify` and `Replacement=False` for both alarms. The [persistent alarm template](../cloudformation/persistent-alarms.yml) keeps the original targets and ALARM actions and adds recovery notifications and runbook links.

CloudFormation finished in `UPDATE_COMPLETE`. Before and after comparison found the metric settings, thresholds, queue targets, and existing ALARM actions unchanged.

| Alarm | Observed state after update | ALARM actions | OK actions |
| --- | --- | --- | --- |
| `ShipHub-TrackingQueueDepthAlarm` | OK | 1 | 1 |
| `ShipHub-TrackingDeadLetterQueueAlarm` | ALARM | 1 | 1 |

The existing SNS topic reported one confirmed subscription and zero pending. No alarm transition was induced. The runbook check passed for five CloudWatch alarms and two Prometheus alerts. Removing the persistent backlog section marker in a temporary copy failed with `Missing runbook section for PersistentTrackingQueueDepthAlarm`.

Inspect ownership and action counts without displaying the account ID or SNS endpoint.

```bash
aws cloudformation list-stack-resources --stack-name shiphub-persistent-tracking-alarms --query 'StackResourceSummaries[].{Alarm:PhysicalResourceId,Status:ResourceStatus}'
aws cloudwatch describe-alarms --alarm-names ShipHub-TrackingQueueDepthAlarm ShipHub-TrackingDeadLetterQueueAlarm --query 'MetricAlarms[].{Alarm:AlarmName,State:StateValue,AlarmActions:length(AlarmActions),OKActions:length(OKActions)}'
```

Apply future changes in this stack from the checked-in template. Review the change set first. To roll back just the notification changes, use an approved CloudFormation update based on the private pre-import configuration. Both resources use `Retain` to preserve the alarms if stack ownership is removed. The lab teardown only targets the lab stacks.

## Runbook CI check

The check rejected each temporary fixture and then passed on the unchanged runbook.

```text
AssertionError [ERR_ASSERTION]: Missing runbook section for ApiNoHealthyTasks
AssertionError [ERR_ASSERTION]: No configured alarm for section ExtraAlarm
AssertionError [ERR_ASSERTION]: Unknown runbook command: docker-compose-typo
AssertionError [ERR_ASSERTION]: Unknown AWS CLI command: cloudformation deploy-typo
Runbook check passed for 3 CloudWatch alarms and 2 local Prometheus alerts.
```

The local CI commands passed with 21 Jest suites and 146 tests, 38 Carrier Mock tests, and four deployment verifier tests. PostgreSQL schema validation passed for fresh and legacy databases. Prometheus reported `SUCCESS: 2 rules found`. The hosted workflow is unverified for these uncommitted changes.

## First scale-down attempt

On 23 December 2026, the API was scaled from one task to zero at 12:02:56 UTC. ECS confirmed `desired=0` and `running=0`. CloudWatch continued to show `OK` during the drill, with the ALB series ending at 12:02 UTC. The bounded attempt timed out and requested restoration at 12:11:52 UTC. The next observed `ALARM` update was at 12:12:46 UTC, 590 seconds after the scale request and after restoration had started. The revised infrastructure uses `FILL(healthy, 0)` and a three-of-five evaluation to make missing periods explicit while allowing for a late sample.

## Successful scale-down rehearsal

```text
Set API desired count from 1 to 0 at 2026-12-23T12:17:33Z.
ALARM at 2026-12-23T17:52:25.587000+05:30, 292 seconds after scale request. API running=0 desired=0.
Restored desired count to 1.
OK at 2026-12-23T17:58:25.589000+05:30, 349 seconds after restore request.
```

ECS rollout, ALB health, and public readiness passed after restore. CloudWatch action history recorded successful SNS publication on both transitions. The topic had zero subscribers, so no human delivery was tested. The only imperative service change was the desired-count drill, restored to the CloudFormation value of one.

## AWS rollback rehearsal

```text
Rehearsal revisions: original shiphub-day41-api:9, candidate shiphub-day41-api:10 (same image, inert marker).
Candidate deployment and public readiness passed.
Restored original stack revision shiphub-day41-api:9 at 2026-12-23T12:34:16Z, 164 seconds after rollback started.
aws: [ERROR]: Your session has expired. Please reauthenticate using 'aws login'.
```

The test exercised the CloudFormation task revision switch with an identical image and a temporary marker. It covers deployment mechanics. Compatibility across different images or database schemas requires separate evidence. The AWS session expired after ECS reported the original revision. On 24 December, ECS and CloudFormation agreed on revision `shiphub-day41-api:9`. The full Day 42 run `day42-d30bc265-c77d-43bf-a76b-e7ca18661845` passed with trace `1-b7fcca40-b696a8c92ed8a25f668903fd`. The temporary rehearsal revision was deregistered.

## AWS teardown rehearsal

Teardown started at 04:01:38 UTC on 24 December 2026 and finished at 04:23:00 UTC. The foundation stack deletion took 770 seconds. All five lab stacks were deleted and the lab SSM namespace was empty.

```text
Verified zero ECS tasks and services before deleting the cluster.
CloudFront distribution absent (NoSuchDistribution).
ALB absent (LoadBalancerNotFound).
RDS instance absent (DBInstanceNotFound).
NAT public IPv4 allocation absent (InvalidAllocationID.NotFound).
Verified NAT gateway deleted and the ALB, RDS instance, and NAT address absent.
Day 41 teardown checks finished at 2026-12-24T04:23:00Z in ap-southeast-2.
Verified actual-cost email alert at 80%.
```

The existing external MongoDB provider was outside this teardown. The USD 5 monthly AWS Budget remained active.

The original lab remained up across the Sydney date boundary while waiting for the peer exercise. The historical run missed the same-day requirement. For subsequent drills, the [teardown recipe](../../../../docs/RUNBOOK.md#tear-down) reserves a 45-minute cleanup window on the deployment day. The operator captures redacted evidence and proceeds with the approved teardown even if written peer findings are still outstanding.

## Operator-only peer preparation

Choose the routine-job option to avoid interrupting the live lab for the peer exercise. Ask a real peer to verify the existing release using only the operations runbook. Share the runbook, task prompt and approved access. Keep credentials and this preparation section private. Do not coach them through commands. Record the UTC start, result and elapsed time. The verification task creates a synthetic seller journey in the lab.

**Prompt to send the peer** — “Using only the ShipHub operations runbook and your lab access, verify the Sydney deployment and identify anything that would stop you from handing it over. Save redacted evidence and note each place you hesitated, asked, or guessed.”

Before handing over, confirm the intended lab is healthy, note its active release and ensure the peer has enough access to run the test. If the exercise stalls, take back control, check the active revision, and rerun the Day 42 verification yourself after correcting the cause. Stop any peer-started diagnostic task that outlives the exercise. The routine-job option does not change task definitions or desired counts. Synthetic data stays in the disposable lab for its scheduled cleanup.

### Peer findings template

| UTC time or elapsed | Runbook step | Hesitated, asked or guessed | What the peer expected | What happened and redacted evidence | Suggested wording or fix |
| --- | --- | --- | --- | --- | --- |
| Pending | Pending | Pending | Pending | Pending | Pending |

Record the peer's preferred attribution, start and finish UTC, exit status, strongest evidence, and whether they required assistance. Apply their actual findings to the runbook and review the changes with the peer before making a commit that names them. The lab owner confirmed completion. The peer's evidence and attribution are still pending.
