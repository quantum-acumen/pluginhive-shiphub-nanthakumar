# Tracking message contract

Messages are UTF-8 JSON in the `shiphub-tracking-event` SQS queue. Consumers must reject unknown versions and leave malformed messages for bounded DLQ redrive. SQS standard queues are at-least-once and do not guarantee order; consumers must be idempotent by `eventId`.

## Envelope v1

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | string | Event name from the table below. |
| `version` | integer | Contract version, currently `1`. |
| `eventId` | string | Stable unique identifier for this logical event. |
| `occurredAt` | RFC 3339 string | Event creation time in UTC. |
| `correlationId` | string | Request/workflow ID propagated across the Order and Tracking services. |
| `payload` | object | Event-specific data. |

## Event types

| Name | Payload fields |
| --- | --- |
| `carrier.tracking-received` v1 | `carrierCode`, `event` (`eventId`, `trackingNumber`, `eventType`, `occurredAt`, optional `message`) |
| `shipment.label-created` v1 | `orderId`, `sellerId`, `shipmentId`, `labelReference`, `label` (JSON artifact content) |
| `shipment.manifest-created` v1 | `orderId`, `sellerId`, `shipmentId`, `manifestReference`, `manifestCreatedAt`, `manifest` (JSON artifact content) |

## Processing rules

- The Order Service generates a correlation ID if the request has no usable `X-Correlation-ID` and carries it unchanged in the envelope.
- The Tracking Service records `eventId` uniquely before acknowledging work. Replays return the prior result and do not create another object.
- Carrier events are passed to the Order Service private callback with the same correlation ID. The Order Service validates transitions and remains the status authority.
- Label and manifest payloads are stored as private JSON objects. S3 object keys are deterministic per shipment and document type. Signed URLs are short-lived and are issued only after Order Service ownership checks.
- A queue message is deleted only after its database and required S3/callback work succeeds. Temporary failures are retried by SQS and eventually sent to the DLQ.
