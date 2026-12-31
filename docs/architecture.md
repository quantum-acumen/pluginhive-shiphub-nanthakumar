# ShipHub architecture and end-to-end flows

ShipHub manages domestic shipping from an order draft to a delivered shipment. The Order API owns business rules and permissions. PostgreSQL owns the editable carrier catalog, MongoDB owns orders and shipments, and the Tracking Service handles queued tracking work and private documents. The included carrier is a simulator.

## System architecture

```mermaid
flowchart LR
    UI["React browser app"]
    Edge["AWS front door: CloudFront and private ALB, or public HTTPS ALB"]
    API["Order API: Express, GraphQL, Socket.IO"]
    Mongo[("MongoDB: orders, shipments, dashboard view, accounts")]
    OrdersDB[("Order PostgreSQL: sellers, carriers, services, rates")]
    Search[("Optional OpenSearch index")]
    Redis[("Shared Redis")]
    Carrier["Private Carrier Mock"]
    Queue["Tracking SQS and DLQ"]
    Tracker["Private Tracking Service"]
    TrackingDB[("Tracking PostgreSQL")]
    Files[("Private S3: labels and manifests")]
    WorkQueue["Import and label queues with DLQs"]
    Bulk["Bulk workers"]
    Uploads[("Private S3: bulk uploads")]
    Webhook["Outbound webhook worker"]
    Partner["Seller HTTPS endpoint"]

    UI -->|"HTTPS and live updates"| Edge --> API
    API --> Mongo
    API --> OrdersDB
    API <-->|"Quote cache, auth, pub/sub"| Redis
    API <-->|"Search projection and ranked IDs"| Search
    API -->|"Check transport and request labels"| Carrier
    Carrier -->|"Signed tracking webhook"| API
    API -->|"Versioned events"| Queue --> Tracker
    Tracker -->|"Private carrier callback"| API
    API -->|"Authorized document lookup"| Tracker
    Tracker --> TrackingDB
    Tracker --> Files
    API --> WorkQueue --> Bulk
    API --> Uploads
    Bulk --> Uploads
    Bulk --> Mongo
    Bulk --> OrdersDB
    Bulk --> Carrier
    Bulk --> Queue
    Bulk -->|"Job progress"| Redis
    Mongo -->|"Event outbox"| Webhook --> Partner
```

The diagram shows the hosted topology with optional integrations. Locally, the browser connects through Vite or directly to Express. Compose runs the same services and separate databases. LocalStack can supply SQS and S3. OpenSearch and outbound webhook delivery require their own configuration.

| Component | Responsibility and rationale | Where to look |
| --- | --- | --- |
| React, TypeScript, Vite | One application shell renders role-specific screens. TypeScript describes request and view shapes. Shared CSS keeps the existing theme. Vite builds the static assets and supplies the login key during development. | [Frontend entry](../client/src/main.tsx), [dashboard](../client/src/components/SellerDashboard.tsx), [API client](../client/src/api), [styles](../client/src/styles) |
| Express and GraphQL | REST exposes workflow resources, GraphQL supplies typed field selection for orders and reference data, and both call the same domain services. Express also serves the built browser app. | [API composition](../server/app.js), [routes](../server/routes), [GraphQL](../server/graphql) |
| MongoDB and Mongoose | Order snapshots, shipment event arrays, and job progress stay with their owning documents. Atomic updates protect revisions, idempotency, and shipment transitions. | [Models](../server/models), [repositories](../server/repositories) |
| PostgreSQL and `pg` | Foreign keys and relational joins protect seller assignments and the carrier catalog. A separate tracking database owns event processing and document metadata. | [Order database schema](../server/db/postgres-schema.sql), [tracking database](../tracking-service/db.js) |
| Redis and Socket.IO | Shared counters, replay claims, quote cache entries, and notifications work across API replicas. The browser subscribes to seller-scoped or Admin events, then refreshes authorized HTTP data. | [Auth rate limiting](../server/middleware/authRateLimit.js), [rate cache](../server/services/rateCache.js), [realtime](../server/realtime.js) |
| OpenSearch | An optional derived index ranks fuzzy customer and product text matches. MongoDB retains the final authorization and filter checks. | [Search index](../server/services/orderSearchIndex.js), [search projection](../server/services/orderSearchProjection.js) |
| AWS SDK, SQS, and S3 | Retriable work crosses queues. Large or private file contents are stored as objects. Consumers track work IDs independently of message delivery. | [Queue code](../server/queue), [Tracking Service](../tracking-service), [bulk jobs](../server/services/bulkJobs.js) |

## Authentication, authorization, and security

1. **Account provisioning.** The Order API bootstraps the initial Admin from configured credentials. An Admin can create a PostgreSQL seller with a linked MongoDB login through `POST /api/v1/sellers` and assign carriers. The legacy reference-only creation path accepts a seller without a login. A newly provisioned or reset seller uses an 8–128 character temporary password and receives a 15-minute password-change token. A replacement password requires at least 15 characters. After replacing the password, the seller signs in again. Normal access JWTs last one hour.
2. **Login envelope.** Express injects the Base64 SPKI public key into the served HTML. Vite obtains it from `HEAD /` during development. API clients can read the same key from `X-ShipHub-Login-Key`. Send `email`, a millisecond Unix timestamp `sentAt`, and an RSA-OAEP ciphertext `encryptedPassword`. OAEP uses SHA-256, UTF-16LE password bytes, and UTF-8 `JSON.stringify([sentAt, email])` as its label. The API accepts timestamps up to two minutes old and 30 seconds ahead. Password setup sends `encryptedPassword` and `encryptedConfirmation` with labels `JSON.stringify([token, "new-password"])` and `JSON.stringify([token, "confirm-password"])` using the password-change bearer token. Passwords are hashed with bcrypt.
3. **Hosted replicas.** API tasks share the 3072-bit RSA PEM `LOGIN_PRIVATE_KEY`. A Redis claim rejects reused login ciphertext across replicas. If the configured replay store is unavailable, login returns HTTP 503. A local instance can generate a temporary key and use in-process replay records without Redis.
4. **Rate limits and ingress.** `TRUST_PROXY_HOPS` is an exact hop count. Direct access uses `0`, an ALB uses `1`, and CloudFront plus ALB uses `2`. Use the configured ingress path for public requests. A 15-minute login window permits 100 attempts per IP and 10 per normalized email. Admin seller provisioning uses separate limits of 20 per IP and 5 per email. Password setup uses 50 per IP and 10 per password-change identity. Rate-limit counters fall back to process-local storage when Redis is unavailable. Replay protection fails closed when configured Redis cannot admit a login.
5. **Role and ownership.** Authenticated requests recheck the MongoDB account and linked active seller. Seller ownership comes from the authenticated identity, including for products, assigned carriers, jobs, documents, and Socket.IO rooms. Admin-only actions are enforced in the API. Reference and user administration can use `USER_ADMIN_API_KEY` where supported. Carrier service and rate administration requires an Admin JWT. Deactivated sellers lose API access even with an unexpired token.
6. **Transport and credentials.** Helmet sets security headers, with production HTTPS settings and a CSP that permits the app's Socket.IO connection. CORS uses `CLIENT_ORIGIN`. Production database guards reject loopback addresses and require PostgreSQL `sslmode=verify-full` with certificate and hostname verification. The lab uses SSM SecureStrings and task execution roles for service secrets. The browser app uses session storage for its access JWT. Vite variables are public configuration.

The [auth service](../server/services/authService.js), [login envelope](../server/services/loginCredentials.js), and [API composition](../server/app.js) define the protocol and enforcement.

## Data ownership, schemas, and migrations

### MongoDB

| Model / collection | Purpose and important constraints |
| --- | --- |
| `Order` / `orders` | Seller ownership, customer, source, product and address snapshots, dates, package dimensions and weight, order status, selected quote, label reservation, and cancellation metadata. External identity is unique across seller, platform, store, and external order ID. A partial unique index protects the original seller's idempotency key. |
| `Shipment` / `shipments` | One shipment per order, unique tracking number, selected carrier/service/price snapshot, label and manifest references, and timestamped carrier or manual events. Conditional updates deduplicate event IDs and enforce state changes. |
| `OrderStatusView` / `order_status_view` | Seller-facing projection keyed by order ID. Stores order and shipment statuses, carrier, tracking number, revisions, ownership holds, and pending search-index work. |
| `User` / `users` and `Product` / `products` | Unique user emails, roles, activity and password version, plus seller-scoped catalog names and categories. Password hashes are excluded from public representations. |
| `BulkJob` / `bulkjobs` | Seller, job kind, idempotency key, upload or order IDs, row results, lease, generation, and publication state. |
| `IntegrationKey` / `integrationkeys` | Seller-scoped credential hash, prefix, scopes, expiry, rotation/revocation metadata, and atomic rate-limit counters. |
| `WebhookSubscription` and `WebhookDelivery` | Seller subscriptions, encrypted signing secrets, event types, delivery leases, retries, and delivery history. Order and shipment writes can attach a webhook outbox. |

### Order PostgreSQL

```mermaid
erDiagram
    SELLERS ||--o{ SELLER_CARRIERS : has
    CARRIERS ||--o{ SELLER_CARRIERS : assigned_through
    CARRIERS ||--o{ CARRIER_SERVICES : offers
    CARRIER_SERVICES ||--o{ CARRIER_RATE_CONFIGURATIONS : prices
    CARRIER_RATE_CONFIGURATIONS ||--o{ CARRIER_RATE_SLABS : defines
    CARRIER_RATE_CONFIGURATIONS ||--o{ CARRIER_RATE_HISTORY : records
```

- `sellers` stores profile, status, business categories, and the nullable legacy preferred carrier. `carriers` stores identity, contact/tracking information, status, and optional shipping policies.
- `seller_carriers` stores the active many-to-many assignment and audit details. An active assignment to an active carrier is required for seller access.
- `carrier_services` identifies named, coded services with active flags. Rates are stored per service. `carrier_rate_configurations` stores the shipping type, zone, currency, prices, route and product restrictions, package limits, effective dates, and revision. `carrier_rate_slabs` stores weight brackets, and `carrier_rate_history` stores audited revisions.
- The schema supports fresh UUID identifiers and compatible legacy numeric reference IDs. The catalog is edited and queried in PostgreSQL. Old cross-border records remain readable where historical compatibility requires it.

### Tracking PostgreSQL and object storage

`tracking_events` tracks processing and completion by unique event ID. `shipment_documents` points to the private S3 object by shipment and document type, with order ID, seller ID, and reference. Deterministic S3 keys support safe write retries. A completed event is skipped on redelivery. Concurrent unfinished deliveries depend on the business operation's own idempotency.

### Migration behavior

Local startup can apply schema and index setup. Hosted tasks use `RUN_STARTUP_MIGRATIONS=false` and a one-off deployment migration. The migration initializes PostgreSQL and MongoDB boundaries, records completed releases in `shiphub_deploy_migrations`, and imports the legacy MongoDB rate catalog and simulator defaults once with a transactional marker. The order idempotency migration uses the recorded import-job seller where available and the order's current seller for other older records. Retire the legacy global index through `npm run migrate:order-idempotency` after all deployed writers use seller scope. The current SQL, migration scripts, and rollback checks are in [database code](../server/db) and [deployment scripts](../server/scripts).

## Orders, carrier rates, and fulfilment

### Draft, edits, and idempotency

- The browser uses GraphQL to create a pending order. REST and the seller integration API share the order service. Base order fields include customer, route, shipment date, estimated delivery date, package count, and weight. Dates use `YYYY-MM-DD`, and estimated delivery must be on or after shipment. Structured shipments use two addresses in the same country, a product from the assigned seller's catalog, its quantity, and package dimensions in centimeters. Flat city-only input remains supported for existing integrations.
- The optional idempotency key is scoped to the original seller. Retries compare a fingerprint of the normalized input, ownership, and applicable metadata. The product snapshot is preserved as order data, so a later catalog change does not invalidate the original request. The unique index resolves concurrent inserts. An explicit order transfer preserves the original key scope and blocks the originating seller from retrieving the transferred order by replay.
- Admins and the owning seller can edit eligible pending orders before label generation. Editing the shipment data invalidates stale rate selection. Reassignment and deletion are Admin actions for eligible pending orders without a selected rate. Reassigning a catalog order requires a matching product from the receiving seller. External orders retain their original seller.
- Admin cancellation has a dedicated conditional write and audit trail. It is limited to pending orders without a label or unresolved label request. Carrier label voiding is unavailable. Order states are Pending, In Transit, Delivered, and Cancelled. Shipment tracking adds states such as Label Created, Manifested, Picked Up, Out for Delivery, and Exception. Allowed shipment milestones can advance the order to In Transit or Delivered. [Shipment transitions](../server/constants/constant.js)

### Carrier catalog and quoting

- The seller Carriers page reads active assigned carriers and active, effective domestic service summaries using one PostgreSQL catalog query. It shows searchable read-only cards and delivery, weight, and currency summaries. Route-specific eligibility is assessed when quoting an actual order.
- Admin rate configurations use linear or slab pricing, currency precision, effective dates, zone restrictions, volumetric rules, chargeable weight rounding, and package limits. Configuration changes use revision checks and history. Multiple matching zones are resolved using restriction specificity and the rate selection rules.
- A comparison starts from the order owner's active assignments, checks current policies and eligible domestic catalog configurations, and probes the Carrier Mock transport before returning quotes. A carrier circuit breaker and bounded retry isolate temporary upstream failures. Redis comparison entries last 60 seconds and are scoped to the seller, order, quote inputs, and catalog revision. Writes invalidate affected entries. Current assignment checks still run, and selection recalculates quotes.
- Label generation reserves the order, validates the selected rate and permissions, and protects repeat requests. A saved label leaves an immutable shipment snapshot, locks order editing, and can be replayed in the authorized flow. A pending labelled shipment can receive a manifest before pickup. Existing cross-border shipments can be read and tracked, while new cross-border fulfilment is rejected.
- Label revalidation checks the selected carrier. The circuit breaker counts transport failures and leaves request-specific rejections visible to the caller.

### Indian address catalogue

The existing Order API serves the catalogue from PostgreSQL. State, city and post-office records have separate tables. A post-office row ties its PIN and state to a city when the source supports the association. The `location_pin_settlements` table stores direct PIN-to-place mappings from the Local Government Directory (LGD). These rows do not assign a post office to a place. An order stores the selected names and optional locality in its existing address fields. Existing orders need no backfill. Other countries retain their existing postal-format rules.

Sender and receiver share the same component and lookup cache. PIN and place searches debounce by 250 ms and cancel unused requests. An unambiguous lookup fills the state and city, town or village. Manual selections remain editable and take precedence over delayed replies. Select a place when a PIN has multiple matches. Changing the state clears the city. Changing the PIN, state or city clears any previously saved locality. City selection leaves the PIN unchanged.

The API caches master data for five minutes in process and uses the configured Redis connection when available. Redis failures fall back to PostgreSQL. Concurrent requests for the same PIN share a lookup, including repeated addresses in bulk jobs. The browser does not receive the full catalogue. Lookup and shipping validation run locally without a live postal-provider dependency.

**API.** All three routes require a ShipHub session JWT and use the existing error envelope.

| Route | Response |
| --- | --- |
| `GET /api/v1/locations/states` | Array of `{ id, name }` records for all states and union territories. |
| `GET /api/v1/locations/cities?stateId=1&q=chen` | `{ cities: [{ id, name }], hasMore }` for one state. Search is optional and results are capped at 50. |
| `GET /api/v1/locations/pincode/600001` | `{ pincode, locations: [{ stateId, state, cityId, city, locality }] }`. `cityId` and `city` are nullable for offices without a place mapping. `locality` is null for direct place mappings. |

Lookup returns `400 INVALID_PINCODE` for invalid format, `404 PINCODE_NOT_FOUND` for a PIN absent from the local directory and `503 LOCATION_LOOKUP_UNAVAILABLE` when the catalogue cannot be queried. Order create and edit reject known invalid PINs or mismatches with `400`, including `PINCODE_MISMATCH`. Pending orders can be saved during a temporary lookup failure or when a known city has no verified association for that PIN. Rate comparison, rate selection, carrier-availability checks and new labels require verified Indian locations. Bulk imports use strict validation and report errors per row. Existing city-only orders have no PIN to check and retain their current workflow.

**Source and refresh.** The bundled catalogue covers 36 states and union territories, 19,300 PINs and 157,087 post-office records. The existing India Post and GeoNames matches remain in place. For PIN and state pairs without a city match, the builder reads the Ministry of Panchayati Raj LGD urban and village PIN reports archived on 8 December 2026. An LGD mapping must match both the PIN and state in the postal directory. District names never supply a city. The updated catalogue has at least one mapped city, town or village for 18,686 PINs. The other 614 PINs have postal state coverage and still need a place mapping. [India Post directory](https://data.gov.in/resource/all-india-pincode-directory-till-last-month) · [2024 CSV mirror](https://github.com/dropdevrahul/pincodes-india) · [GeoNames postal data](https://download.geonames.org/export/zip/) · [GeoNames place data and attribution](https://download.geonames.org/export/dump/) · [LGD urban PIN report](https://data.gov.in/resource/local-government-directory-lgd-local-bodies-pin-codes) · [LGD village PIN report](https://data.gov.in/resource/local-government-directory-lgd-villages-pin-codes) · [LGD archives](https://ramseraph.github.io/opendata/lgd/archives/)

The existing migration seeds an empty catalogue and upgrades the previous bundled version. It preserves operator-imported versions with a different checksum. To rebuild, download the India Post CSV, the GeoNames postal and place ZIPs, and the LGD `pincode_urban` and `pincode_villages` CSVs. The builder records input checksums and also accepts an optional reviewed `--verified-cities` CSV with `pincode,state,city,locality` columns. Reviewed entries must refer to an office in the same India Post input. Use Python 3.11 or later for this command.

```bash
python3 server/scripts/build-india-locations.py india-post.csv postal-IN.zip places-IN.zip /tmp/india-locations.json.gz \
  --lgd-urban pincode_urban.csv --lgd-villages pincode_villages.csv
npm run locations:import -- /tmp/india-locations.json.gz
```

Run the import against the existing order `DATABASE_URL` after the schema migration. Imports are transactional, preserve IDs for unchanged places, leave MongoDB orders untouched, and skip an unchanged catalogue. Let the five-minute server cache expire after a refresh before judging changed results. Check a known PIN, a multi-office PIN, and any reviewed mappings before promoting the refreshed dataset.

### Tracking, live delivery, and dashboard projection

Carrier callback deduplication uses the carrier, tracking number, and event ID. Existing completed queue records remain eligible for deduplication when their stored carrier and tracking number match. The release migration removes the obsolete global MongoDB event-ID index. Each shipment update still checks for duplicate events atomically.

The Order API passes the authorized seller and shipment IDs to the Tracking Service for document lookup. The tracking role can check an exact document key through a prefix-limited S3 lookup when a metadata request returns `403`. The lookup preserves a genuine read denial when the key exists. Document publishing retries through the MongoDB outbox until SQS accepts the message. Recovery after SQS redrive remains an operator action.

```mermaid
sequenceDiagram
    participant C as Carrier Mock
    participant A as Order API
    participant Q as Tracking SQS
    participant T as Tracking Service
    participant D as MongoDB and projection
    participant R as Redis
    participant P as Other API replicas
    participant B as Seller or Admin browser
    C->>A: Signed carrier tracking event
    alt Tracking queue configured
        A->>Q: Enqueue validated versioned event
        A-->>C: HTTP 202
        Q->>T: Deliver event
        T->>A: Authenticated private callback
    else Direct webhook processing
        Note over A: Apply event in the webhook request
    end
    A->>D: Apply deduplicated update and project current status
    A-->>B: Notify authorized local sockets
    A-->>R: Publish notification to other API instances
    R-->>P: Fan out the notification
    P-->>B: Notify authorized sockets on that instance
    B->>A: Refetch list or details
    Note over T,Q: Acknowledge queued event after successful processing
```

- The Tracking Service also consumes label and manifest events, writes private S3 objects, and registers the document references in PostgreSQL. The API authorizes documents before asking the private tracking endpoint for a short-lived signed URL. Manifest preview can be served from the saved shipment. Queue processing retries transient failures and keeps failed events available through dead-letter handling.
- The carrier webhook checks the signature over the raw body. Direct and queued delivery share the same processor. Older milestones can be retained in history without replacing current state. Shipment update notifications are deduplicated within a bounded window per API process and go to the relevant seller and Admin rooms.
- The seller dashboard uses a read projection. Order and shipment writes record pending work in the same document update. The background projector backfills and resumes this work, uses revision fences and ownership holds, and coalesces intermediate updates. Carrier callbacks project before sending the notification. MongoDB source documents remain authoritative.
- The browser reconnects with catch-up reads and supports WebSocket and long-polling transport. It polls as a fallback, refreshes only relevant order views, and coalesces in-flight REST and GraphQL reads within the same session. Opening Carriers fetches assignments and service summaries rather than refreshing Orders. Products load when a product picker needs them, and feature flags are reused within the dashboard session.
- `customerName` uses a case-insensitive literal substring match in MongoDB. With OpenSearch configured, `q` uses fuzzy customer and product search. Ranked IDs are limited to 1,000 candidates and filtered by live MongoDB ownership, deletion state, and other query predicates. Without OpenSearch configured, `q` uses case-insensitive MongoDB substring matching and allows one typo in single-word queries of 4–32 characters. Projection and index lag can be observed separately.

## Bulk jobs and public integrations

Uploads accept CSV or JSON with up to 250 rows and 256 KiB. CSV supports JSON-encoded structured addresses and dimensions. The seller UI validates first, shows row errors, and confirms valid rows for execution. The public bulk order endpoint submits external orders for execution. Job identity is scoped to seller, kind, and idempotency key. For CSV imports, a seller-scoped hash of the file content rejects repeat uploads. A separate fingerprint of each normalized order catches duplicate rows within a file and across imports. Different normalized order details represent a new row. Generations, publication claims, worker leases, and per-job row keys support retry and resume. If an import reports that its source file is unavailable, upload it again to start a replacement job.

Bulk labels use an existing selected quote or an explicitly chosen cheapest-rate policy. Mixed-currency quotes require manual selection. Bulk imports and labels use the shared domestic validation, seller permissions, rate service, and fulfilment rules.

Integration keys use `Authorization: Bearer <key>` and carry `orders:read` or `orders:write`. The raw key is shown at creation or rotation. MongoDB stores the hash and applies a 90-request limit per key and clock minute. External identity is scoped to the seller, platform, store, and external order, including after an order is deleted.

Optional outbound webhooks send event and order identifiers, timestamps, and applicable statuses. The worker signs the timestamp and exact body with HMAC-SHA256, checks public HTTPS destinations, and uses the checked network address to mitigate DNS rebinding. Delivery claims, bounded retries, and seller-scoped history support recovery. Deploy the workers with the [bulk stack](../infra/aws/deploy/cloudformation/bulk-jobs.yml) and the configuration described in the [operations runbook](RUNBOOK.md).

## API inventory

The following paths are relative to the Order API origin. REST uses structured `error.code`, `error.message`, and optional validation details. GraphQL uses `errors[].extensions.code`. See the [REST routers](../server/routes), [GraphQL schema](../server/graphql/schema.graphql), and [public OpenAPI specification](../client/public/openapi.yml) for payloads and method details.

| Area | Implemented surface |
| --- | --- |
| Health, configuration, and browser bootstrap | `GET /health`, `/health/live`, `/health/ready`, `/metrics`, and `/api/v1/features`. `HEAD /` exposes the login public key, and `GET /` serves the app. Hosted ingress restricts metrics. |
| Authentication | `POST /api/v1/auth/login`, `POST /api/v1/auth/password/change`, and `GET /api/v1/auth/me`. Admins provision sellers through `POST /api/v1/sellers`. |
| User and seller administration | `GET/POST /api/v1/users` and `/api/v1/sellers`. `GET/PATCH/DELETE` on each `/:id`. `GET /api/v1/sellers/business-categories` supplies category choices. |
| Carrier administration and seller reads | `GET/POST /api/v1/carriers`, `GET/PATCH/DELETE /api/v1/carriers/:id`, and seller-only `GET /api/v1/carriers/permitted`. Deleting a carrier deactivates it. |
| Admin carrier services and rates | `GET /api/v1/carriers/:id/rate-card`. `GET/POST /api/v1/carriers/:id/services` and `PATCH .../services/:serviceId`. Under `.../rate-card/configurations`, list or create at the base, preview with `POST /preview`, edit with `PATCH /:configurationId`, toggle with `PATCH /:configurationId/status`, and read with `GET /:configurationId/history`. |
| Seller product catalog | `GET/POST /api/v1/products` for the seller's own catalog or an authorized Admin's selected seller. |
| Orders | `GET/POST /api/v1/orders`. `GET/PUT/DELETE /api/v1/orders/:id`, `PATCH .../:id/status`, and Admin `PATCH .../:id/seller`. |
| Search and seller dashboard | `GET /search/orders`, `/api/v1/search/orders`, or `/api/v1/orders/search/orders`. Seller dashboard reads use `GET /dashboard/orders` or `/api/v1/dashboard/orders`. |
| Quote and shipment workflows | Under `/api/v1/orders/:id`, `POST /rates` compares, `POST /rate` selects, `GET /shipment` reads tracking, `GET /shipment/documents/:type` reads a label or manifest, `POST /shipments/labels` generates a label, `POST /shipments/manifest` generates a manifest, and `PATCH /shipment/status` records an allowed manual milestone. |
| Incoming carrier events | `POST /api/v1/webhooks/carriers/:carrierCode` accepts authenticated carrier events. Queue-enabled deployments return HTTP 202 on enqueue. |
| Bulk jobs | `/api/v1/orders/bulk` for imports and `/api/v1/orders/labels/bulk` for labels. Use `POST` at the base, `GET /:jobId`, and `POST /:jobId/retry`. Imports also support `POST /:jobId/confirm` and `GET /:jobId/errors`. |
| Seller integration settings | Under `/api/v1/integrations`, `GET/POST /keys`, `POST /keys/:id/rotate`, and `DELETE /keys/:id`. With webhooks configured, `GET/POST /webhooks`, `DELETE /webhooks/:id`, and `GET /webhooks/:id/deliveries`. |
| Public seller API | `GET/POST /public/v1/orders`, `POST /public/v1/orders/bulk`, `GET /public/v1/orders/bulk/:jobId`, `GET /public/v1/orders/:orderId`, and `GET /public/v1/orders/:orderId/tracking`. |
| GraphQL | `POST /graphql`. Queries are `orders`, `order`, `sellers`, `seller`, `users`, and `user`. Mutations are `createOrder`, `updateOrder`, `updateOrderStatus`, `createUser`, `updateUser`, and `deleteUser`. Admins choose a seller on order creation, and seller mutations derive ownership from the session. Request-local loaders batch seller relationships, and query depth is capped at five. |
| Live and private endpoints | Socket.IO uses `/socket.io`. The private Order listener implements `POST /internal/events/carrier` and `POST /internal/events/shipment-status`. Tracking exposes private `GET /internal/documents/:orderId/:type`. Internal requests carry `X-ShipHub-Internal-Event`. |
| Carrier Mock | `GET /health` or `/health/live`, `GET /metrics`, and `POST /rates`, `/labels`, and `/events` with `x-api-key`. Optional fault rules under `/admin/faults` are for isolated test environments. |
| Private worker health | Tracking exposes `GET /health/live`, `/health/ready`, `/health`, and `/metrics`. Bulk and webhook worker liveness and metrics are available on the configured worker metrics listener. |

List APIs use `page` and `pageSize` where paginated. Order search uses `page` and `limit`. Search supports `status`, `shipmentStatus`, `source`, `shipmentType`, `orderId`, `carrier`, `service`, `trackingNumber`, `customerName`, `productName`, shipment dates `dateFrom/dateTo`, creation dates `createdFrom/createdTo`, and `sort`. Admins can additionally scope search to `sellerId`. Use `q` for customer or product text search. Shipment-type filtering accepts `DOMESTIC`. Document type is `label` or `manifest`, with `format=preview` supported on the document endpoint.

These read-only examples use different credentials for the browser API and the seller integration API:

```sh
curl -fsS --get http://localhost:4000/api/v1/search/orders \
  -H "Authorization: Bearer $SELLER_TOKEN" \
  --data-urlencode 'customerName=Chris' --data-urlencode 'source=manual'

curl -fsS http://localhost:4000/public/v1/orders \
  -H "Authorization: Bearer $SELLER_API_KEY"
```

## AWS infrastructure and deployment

| Layer | Current implementation |
| --- | --- |
| Ingress and networking | The lab foundation builds a VPC, two Availability Zone subnet pairs, NAT egress, an S3 gateway endpoint, and service-scoped security groups. The default deployment uses CloudFront and a VPC origin with an internal ALB. Direct ALB mode uses ACM and Route 53. The ALB routes public traffic only to the API, checks `/health/ready`, blocks internal and metrics paths, and uses target stickiness for Socket.IO polling. |
| Compute and discovery | ECS Fargate runs the API, Tracking Service, and Carrier Mock, with one task per service in the base lab template. Private DNS uses AWS Cloud Map. A separate migration task runs before service rollout. The optional bulk stack defines import, label, and webhook workers and scaling for queue-driven workers. |
| Data and integrations | Private encrypted RDS PostgreSQL 17 hosts the order and tracking databases with separate application credentials. The lab uses externally supplied MongoDB and Redis. OpenSearch can be configured using an existing endpoint. ECR stores immutable application and carrier images. SQS/DLQs and private S3 buckets serve tracking and optional bulk work. |
| Access and operations | Separate IAM execution and runtime roles fetch SSM parameters or grant service-specific access to queues, buckets, logs, and traces. The lab includes deployment and alarm scripts plus budget verification. The base RDS settings and teardown are lab-oriented. Production operators should use the [readiness checklist](PRODUCTION-READINESS.md) when choosing production settings. |

Templates live in the [foundation](../infra/aws/deploy/cloudformation/foundation.yml), [ECS services](../infra/aws/deploy/cloudformation/services.yml), [tracking resources](../infra/aws/tracking-events.yml), and [bulk jobs stack](../infra/aws/deploy/cloudformation/bulk-jobs.yml). Read the [deployment runbook](../infra/aws/deploy/runbooks/deployment.md#deployment-runbook) for prerequisites and recovery.

```mermaid
flowchart LR
    Inputs["Tested commit or lab snapshot"]
    Images["ECR images tagged by release SHA"]
    Migration["One-off database migration"]
    Rollout["ECS service rollout and readiness"]
    Verify["Revision, isolation, delivery, and telemetry checks"]
    Recovery["Restore prior service revisions"]
    Inputs --> Images --> Migration -->|"Successful exit"| Rollout --> Verify
    Rollout -->|"Rollout failure"| Recovery
```

- **Lab release.** `lab.sh` provisions the foundation, event resources, and runtime bindings, records task revisions and migration status under the foundation generation, MongoDB binding, and release SHA, and rolls out ECS services. Retain the same deployment state directory for verification and teardown. The verifier can detect a unique matching release when `IMAGE_SHA` is unset. An explicit mismatched SHA returns a diagnostic. Verification runs an authenticated synthetic shipment, so use an authorized lab. [Verification and recovery](../infra/aws/deploy/runbooks/deployment-verification.md)
- **GitHub deployment.** The optional workflow follows a successful same-repository `main` push, rechecks that the SHA is still current, assumes a configured role via GitHub OIDC, renders task definitions, publishes immutable images, and gates service updates on the migration result. Rollout recovery restores prior task revisions. It does not reverse schema changes. [Deploy workflow](../.github/workflows/deploy.yml)

## Observability, reliability, and verification

- **Local.** Services emit correlated logs and OpenTelemetry traces to Jaeger. Prometheus scrapes metrics and Grafana renders dashboards. Observe request duration, errors, readiness, queue backlog and lag, rate/cache behavior, and projection/index lag. The [Compose file](../docker-compose.yml) and [observability configuration](../observability) show the wiring.
- **AWS.** JSON logs go to CloudWatch Logs. Lab collector sidecars export trace data to X-Ray and publish CloudWatch metrics through EMF under `ShipHub/Lab`. Correlation IDs follow HTTP and SQS boundaries, and the verifier matches log, trace, and metric evidence for the same delivery. [Collector configuration](../infra/aws/deploy/observability/collector.yml)
- **Recovery.** Inspect readiness, queue age/DLQ, carrier reachability, and projection lag together. Retry transient bulk rows through their job, preserve the original idempotency key, and resume queued work after leases expire. Use the [operations runbook](RUNBOOK.md) and [recorded lab evidence](../infra/aws/deploy/runbooks/operations-evidence.md).
- **Testing.** CI runs ESLint and Oxlint, a production client build, Vitest and React Testing Library, Playwright Chromium, Jest/Supertest with disposable MongoDB/PostgreSQL/Redis, Node carrier tests, PostgreSQL fresh/legacy migration validation, and offline deployment/rollback checks. The [README test commands](../README.md#tests-and-ci) mirror these checks. [CI workflow](../.github/workflows/ci.yml)
- **Performance evidence.** Local and hosted k6 workloads are documented separately. Use the tested revision, scenario, and measured interval when interpreting results. [Performance testing](../infra/aws/deploy/runbooks/performance-testing.md)
