# Iteration 7 service boundary decision

## Decision

Split tracking event processing and generated shipment documents into a Tracking Service. Keep the Order Service as the system of record for users, sellers, carriers, orders, selected rates, and the seller-facing shipment projection. The Order Service continues to authorize seller requests and orchestrate synchronous carrier rate, label, and manifest calls.

The Tracking Service consumes versioned events from SQS, owns its PostgreSQL event and document metadata, uploads label and manifest JSON artifacts to a private S3 bucket, and provides short-lived signed download URLs. It calls an authenticated private Order Service endpoint to apply carrier tracking events. The Order Service remains authoritative for order and shipment status; the Tracking Service's event ledger records what it received and the result of processing.

## Data ownership

| Data | Owner | Notes |
| --- | --- | --- |
| Users, sellers, carriers, orders, selected rates | Order Service | MongoDB owns users/orders; PostgreSQL owns seller/carrier references. |
| Seller-facing shipment status projection | Order Service | Existing shipment API and socket updates use this projection. |
| Consumed tracking event ledger | Tracking Service | PostgreSQL unique event IDs make SQS redelivery idempotent. |
| Label and manifest objects | Tracking Service | JSON artifacts in a private S3 bucket; object keys and metadata live in Tracking Service PostgreSQL. |
| SQS delivery state | AWS SQS | At-least-once queue with bounded redrive to a DLQ. |

## Communication and contract

The Order Service publishes messages to the tracking SQS queue. The Tracking Service long-polls that queue, stores a message as processing, performs the event-specific action, records completion, and only then deletes the message. Carrier tracking events are applied through the Order Service's private authenticated callback. Label/manifest events are written to S3 and indexed in the Tracking Service database. A seller asks the Order Service for a document link; after checking ownership, the Order Service asks the Tracking Service to create a short-lived presigned URL.

Every message has `type`, `version`, `eventId`, `occurredAt`, `correlationId`, and `payload`. Current message types are `carrier.tracking-received` v1, `shipment.label-created` v1, and `shipment.manifest-created` v1. See [the contract](iteration-7-message-contract.md).

The Order Service takes an incoming `X-Correlation-ID` when valid or generates a UUID. It includes that ID in the SQS envelope and logs. The Tracking Service logs it on receipt and processing, and forwards it to the Order Service callback.

## Why this boundary

Carrier events arrive asynchronously, can be duplicated, and can be delayed by outages. They have different scaling, retry, and operational needs from interactive order creation. Moving event consumption and document storage gives those responsibilities an independent process, database, health check, and S3 permissions. The Order Service remains the access-control boundary and owns business records so this first split avoids duplicating seller/order authority or exposing internal service credentials to the browser.

This is a deliberately incremental split. The Order Service still orchestrates label and manifest creation and maintains a shipment read projection. Moving those synchronous workflows or the read projection later would require a separate migration of API contracts and ownership rules.

## Run and configure

Deploy `infra/aws/tracking-events.yml` with a globally unique `DocumentsBucketName` before starting the full stack. The template creates the source queue, DLQ, private S3 bucket, and scoped Order/Tracking task roles. Keep AWS credentials out of source control and images; use task roles in AWS. Local Compose may receive sandbox credentials through the standard AWS environment variables.

```sh
aws cloudformation deploy \
  --template-file infra/aws/tracking-events.yml \
  --stack-name shiphub-iteration-7 \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides DocumentsBucketName=replace-with-a-globally-unique-name
docker compose up --build
```

For host-run development, start MongoDB, the Order PostgreSQL database, and `tracking-postgres`; run `npm run dev` for the Order API and web client, then run `npm run start:tracking` in another terminal. Check `http://localhost:4000/health` and `http://localhost:4008/health`. The local tracking database uses `TRACKING_DATABASE_URL`; Docker Compose overrides it to use the isolated `tracking-postgres` container.

| Variable | Used by | Purpose |
| --- | --- | --- |
| `AWS_REGION` | Both services | AWS region for SQS and S3. |
| `TRACKING_QUEUE_URL` | Both services | SQS source queue URL. The Order Service sends; the Tracking Service consumes. |
| `TRACKING_DLQ_URL` | Deployment/operations | Queue output for inspection and redrive; configure the source queue redrive policy in AWS. |
| `TRACKING_DATABASE_URL` | Tracking Service | Dedicated PostgreSQL database for event ledger and document metadata. |
| `TRACKING_DOCUMENTS_BUCKET` | Tracking Service | Private S3 bucket created by the template. |
| `TRACKING_SERVICE_PORT` | Tracking Service | Health and internal URL service port (default `4008`). |
| `TRACKING_SERVICE_HOST` | Tracking Service | Listen address (default `0.0.0.0` in Compose). |
| `TRACKING_SERVICE_INTERNAL_URL` | Order Service | Private base URL used to request signed document links. |
| `ORDER_SERVICE_INTERNAL_URL` | Tracking Service | Private base URL for the Order Service callback listener (default `http://localhost:4007` for host-run development). |
| `INTERNAL_EVENT_SECRET` | Both services | Shared secret for private callbacks and signed-URL requests. |
| `TRACKING_SIGNED_URL_SECONDS` | Tracking Service | Lifetime of a presigned document link (default `300`). |
| `TRACKING_VISIBILITY_TIMEOUT_SECONDS` | Tracking Service | SQS visibility window while a message is processing (default `60`). |
| `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | Tracking Service | Optional S3-compatible endpoint settings for local development. Leave unset for AWS S3. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | Local development only | Optional AWS SDK credentials. Prefer IAM task roles in AWS. |

The mock carrier currently returns structured label metadata rather than a PDF. The Tracking Service stores that label metadata and manifest metadata as private JSON objects; real printable carrier files can replace those payloads without changing the ownership or event flow.
