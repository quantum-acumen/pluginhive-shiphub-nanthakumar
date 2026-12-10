# Iteration 6: event-driven ShipHub

This document records the original Iteration 6 worker design. Iteration 7 replaces that worker with the independently deployed Tracking Service; see [the current service boundary](iteration-7-service-boundary.md), [message contract](iteration-7-message-contract.md), and [trade-offs](iteration-7-tradeoffs.md) before using current run instructions.

## Architecture

```mermaid
flowchart LR
  Seller[React seller dashboard] <-->|HTTPS API and authenticated Socket.IO| API[ShipHub API]
  API -->|MongoDB orders and shipments| Mongo[(MongoDB)]
  API -->|PostgreSQL sellers and carriers| PG[(PostgreSQL)]
  API -->|SQS SendMessage, async| Queue[[shiphup-tracking-event]]
  Queue -->|long poll, at least once| Worker[Tracking worker]
  Worker -->|MongoDB shipment update| Mongo
  Worker -->|PostgreSQL order status| PG
  Worker -->|signed update on unpublished internal listener| InternalAPI[API internal listener]
  InternalAPI -->|shipment:status| API
  Queue -->|after five receives| DLQ[[shiphup-tracking-event-dlq]]
  Carrier[Carrier mock service] -->|signed HTTPS webhook| API
  API -->|synchronous rates and label calls| Carrier
```

The API task role can send messages only to the tracking queue. The worker task role can receive, delete and inspect attributes only on that queue. Queue creation and redrive configuration belong to the infrastructure deployment identity, not either application role. AWS credentials use the SDK's standard provider chain; use ECS task roles in AWS and uncommitted local environment configuration when running Compose against the sandbox.

## Queue or SNS topic

An SQS queue stores work until one consumer processes and deletes each message. Standard queues provide at-least-once delivery, so a consumer can receive a message more than once. An SNS topic fans one publication out to multiple subscribers; each SQS subscription then gives that subscriber an independent backlog. ShipHub uses SQS because a tracking event is one unit of work for the shipment worker. If analytics or notifications later need independent copies, SNS can fan out to separate queues.

## Event walkthrough

1. The carrier mock signs the exact JSON bytes with the shared webhook secret. The API checks that signature, carrier event fields, event type and timestamp before accepting the event.
2. The API sends `{ event, carrierCode, correlationId }` to SQS and returns `202 Accepted`. If SQS is unavailable, it returns an error so the carrier can retry; it does not claim the event was accepted.
3. The worker long polls batches of up to ten. It records the SQS message ID and receive count in structured outcome logs.
4. The worker applies the event using an atomic MongoDB update that requires both a valid current status and an event ID not already present in the shipment event history. This makes redelivery safe across worker restarts and concurrent consumers.
5. It updates the corresponding order status in PostgreSQL. If either data store fails, it leaves the SQS message undeleted. A retry that finds the event already recorded replays the order status synchronization without adding the event again.
6. After the update succeeds, the worker sends a minimal notification to the API's separate internal listener using `INTERNAL_EVENT_SECRET`. This listener uses `INTERNAL_API_PORT` (default 4007), and Compose does not publish that port to the host. Only services on the Compose network should be allowed to reach it; deployments outside Compose must restrict this listener at the network firewall/security-group layer. The public API listener does not mount this route. The API sends `shipment:status` only to the owning seller room (and the administrator room for administrators). Clients refresh API data after receiving it; reconnecting clients also refetch.
7. The worker deletes only successfully processed or duplicate messages. Invalid transitions and unknown shipments are logged as permanent failures and left for the queue's bounded redrive policy. After five receives, SQS moves them to the DLQ. Temporary database, timeout and AWS errors remain retryable.

### Delivery and recovery settings

The standard queue has a 60 second visibility timeout, 20 second long polling and a redrive maximum of five receives. The worker processes messages with up to ten concurrent in-flight messages per poll. Sixty seconds allows ordinary database work to complete; prolonged outages cause redelivery and eventually DLQ isolation instead of holding messages indefinitely. Queue retention is fourteen days. Since the queue is standard, ordering is not guaranteed and delivery is at least once; durable event IDs provide idempotent effects, not transport-level exactly-once delivery.

Inspect a DLQ message with `aws sqs receive-message --queue-url "$TRACKING_DLQ_URL" --max-number-of-messages 1 --attribute-names All --message-attribute-names All`. Fix the underlying shipment/data issue first. If only the event payload needs correction, send the corrected body to `TRACKING_QUEUE_URL` with `aws sqs send-message`, then delete the original DLQ message using its receipt handle. For an unchanged corrected failure, use SQS's redrive task to send messages back to the source queue. Record the message/event ID and reason in the incident notes before deleting anything.

## Failure-mode table

### Baseline before hardening

Before per-carrier requests and circuit breakers, a timeout or malformed reply from the carrier endpoint failed the whole rate-shopping request. Sellers saw a generic carrier-unavailable error and lost healthy carrier quotes; the API had no per-carrier circuit state or partial-result log. Label calls were bounded by a timeout, but retrying them automatically could create duplicate labels, so label calls remain single-attempt.

| Failure | Detection | ShipHub response | Seller view |
| --- | --- | --- | --- |
| One carrier fails or times out | 3 second carrier timeout, malformed response, HTTP error | One safe retry with 100 ms backoff; per-carrier circuit opens after three failed rate requests and probes after 15 seconds; other rates return | Available rates plus a list of unavailable carriers |
| All rate carriers fail | No successful rate response | Return `503 ALL_CARRIERS_UNAVAILABLE`; application remains available | Clear retry message |
| Label request fails | Timeout or carrier error | No automatic retry of label creation; order remains pending with its selected rate so seller can retry | Error message and retry action |
| SQS unavailable during webhook | SendMessage error | Webhook returns an error, allowing carrier retry | No false success; event may be retried by carrier |
| Worker or database unavailable | Poll/database error logs; message not deleted | SQS visibility expires and the message is retried | Dashboard remains unchanged until processing succeeds |
| Invalid transition or unknown shipment | Service returns 4xx | Log as permanent failure; SQS redrive isolates it after five receives | No invalid status applied |
| Duplicate event delivery | Event ID already exists in shipment event history | No duplicate shipment event; complete order status synchronization and delete duplicate | No duplicate transition |
| Dashboard socket disconnect | Socket.IO reconnect state | Client refetches orders on reconnection | Live status shows disconnected, then recovers and reloads current data |

The API, worker, and carrier mock use explicit timeouts; database startup has bounded connection retries. MongoDB owns orders, shipments and the durable tracking-event history. PostgreSQL owns seller and carrier reference records.

## Configuration and running

Set the following values in the existing uncommitted `.env` file. Never put AWS keys in source control or build arguments. In AWS, assign the generated task roles to the API and worker tasks and omit static AWS keys. The Compose sample accepts local credentials through environment variables only for sandbox development.

| Variable | Purpose |
| --- | --- |
| `AWS_REGION` | Region containing both queues |
| `TRACKING_QUEUE_URL` | Source queue URL |
| `TRACKING_DLQ_URL` | Dead-letter queue URL for operator inspection |
| `TRACKING_VISIBILITY_TIMEOUT_SECONDS` | Worker receive visibility timeout (default 60) |
| `INTERNAL_EVENT_SECRET` | Shared API/worker notification authentication secret (32+ bytes in production) |
| `INTERNAL_API_PORT` | API's private worker callback listener (default 4007; do not publish or expose publicly) |
| `INTERNAL_API_HOST` | Bind address for the internal listener (Compose uses `0.0.0.0` inside its private network; local development defaults to `127.0.0.1`) |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | Optional local SDK environment credentials; never needed with an AWS task role |

Deploy `infra/aws/tracking-events.yml` in the sandbox region to create the queue, DLQ and separate ECS API/worker task roles. Its `MaximumReceiveCount` parameter defaults to five. Use the outputs for the queue URLs and task role ARNs. The template grants no wildcard actions or resources. Verify least privilege by using the API role to send a message, then confirming `aws sqs purge-queue --queue-url "$TRACKING_QUEUE_URL"` is denied. Do not attach administrator or SQS full-access policies.

For the Iteration 6 layout, the worker ran as `tracking-worker`. The current Compose service is `tracking-service`; stop it with `docker compose stop tracking-service`, send signed carrier events, inspect the queue backlog, and restart it with `docker compose start tracking-service`. Current service startup and environment configuration are documented in [Iteration 7](iteration-7-service-boundary.md). The CI cross-service integration uses an in-memory database/document store and local HTTP callback; unit tests mock the SQS client.

## Socket event

`shipment:status` payload fields: `sellerId`, `orderId`, `orderStatus`, `shipmentStatus`, `eventId`, and `occurredAt`. Connections authenticate with the existing JWT in the Socket.IO auth handshake. Seller sockets join only their seller room. An invalid or expired JWT is rejected. The client removes listeners and disconnects on logout/component unmount; Socket.IO reconnect plus a data refetch recovers updates missed during downtime.

## Limitations and next steps

The workspace has no AWS sandbox credentials or account context, so queue provisioning, IAM refusal evidence, DLQ redrive evidence and real AWS end-to-end execution must be completed in the provided sandbox. The current Compose stack targets the sample AWS account resources and does not create AWS resources itself. Cross-database order/shipment updates are retried and idempotent but are not a distributed transaction. A notification outage can delay live delivery; clients recover by refetching on reconnect. Add a persistent outbox if delivery notification itself must be guaranteed independently of the queue message lifecycle.
