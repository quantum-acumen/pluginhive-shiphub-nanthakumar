# ShipHub Shipping Management

ShipHub is a React/Vite seller and admin portal backed by a versioned Node.js API. Orders and user accounts are stored in MongoDB; seller and carrier reference data, services, and editable shipping rates are stored in PostgreSQL. Admins and sellers use the same email/password login and receive role-specific JWT access. Sellers can only access assigned orders; admins can manage orders and seller accounts. A mock carrier runs alongside the API in Docker Compose for availability checks, labels, and signed tracking webhooks.

## Start here

- New developer. Set up [the local Compose stack](#run-the-complete-stack-with-docker-compose), try the [browser workflow](#browser-user-flow), and run [the tests](#tests-and-ci).
- On-call operator. Open the [operations runbook](docs/RUNBOOK.md) for incident response, dashboard signals, and routine jobs.
- Launch reviewer. Read the [production readiness checklist](docs/PRODUCTION-READINESS.md), the [performance test results](infra/aws/deploy/runbooks/performance-testing.md), and the [alarm, rollback, and teardown evidence](infra/aws/deploy/runbooks/operations-evidence.md).

## Bulk orders, labels, and integrations

Use **Import orders** beside **Create order** to upload a CSV or JSON file. Validation shows valid and invalid rows before confirmation and offers a downloadable error report. Use the order-table checkboxes to select orders on the current page, check rates, and confirm label generation. Orders with a missing rate can use a rate you choose in the order details. You can also explicitly authorize the cheapest eligible rate in the bulk confirmation dialog.

The seller **Integrations** settings manage scoped API keys and, when configured, outbound webhooks. The [public OpenAPI specification](client/public/openapi.yml) describes the generic seller API. Use **Order source** to filter manual, file import, and external API orders.

To enable uploads in the existing Vite dashboard on `localhost:5173`, start the local queue and storage services.

```bash
docker compose -p shiphub-dev-bulk -f infra/local/bulk-compose.yml up -d --wait localstack
```

Add `BULK_LOCALSTACK_URL=http://127.0.0.1:4566` to the workspace `.env` and restart the development API. This development setting runs the bulk consumer in the API process and uses your current databases. The existing tracking queue keeps its own AWS configuration.

To run bulk jobs against LocalStack, use the performance Compose overlay with a separate project. Complete the PostgreSQL TLS setup in the local instructions first.

```bash
docker compose -p shiphub-local -f docker-compose.yml -f infra/aws/deploy/load/compose.yml up -d --build api bulk-worker tracking-service redis
```

Open `http://127.0.0.1:4400`. No AWS account is required for this compose project. See the [bulk and integration flow, configuration, and recovery instructions](docs/architecture.md#bulk-jobs-and-public-integrations).

## AWS lab and observability

The Sydney lab (`ap-southeast-2`) runs on ECS Fargate. New deployments use the `shiphub-lab` names directly. Use the original deployment scripts to clean up any older lab before provisioning a new one. CloudFormation manages the lab, and `infra/aws/deploy/lab.sh` handles provisioning, release, status, and teardown. Use the [AWS routine jobs](docs/RUNBOOK.md#routine-jobs) for operator commands and verify the intended account, region, and Budget before provisioning.

- [Deployment verification](infra/aws/deploy/runbooks/deployment-verification.md#deploy-verify-and-tear-down) checks deployed revisions, readiness, a synthetic shipment through delivery, and the corresponding logs, traces, and metrics.
- [Performance testing](infra/aws/deploy/runbooks/performance-testing.md) covers isolated local k6 tests and same-region Fargate tests for rates and signed webhooks. Run deployment verification before sending AWS load.
- [Dashboard and alarm procedures](docs/RUNBOOK.md#dashboard-guide) explain what each widget measures, how to verify an alert, and when to escalate.

See the [cloud deployment plan](docs/cloud-deployment.md) and the [AWS naming and migration guide](infra/aws/deploy/runbooks/resource-naming.md) for resource names and compatibility settings.

## Order-status dashboard and CQRS

The seller dashboard reads the indexed MongoDB `order_status_view` through `GET /dashboard/orders` (also `GET /api/v1/dashboard/orders`). The endpoint requires a seller access token, supports `page`, `pageSize`, and `customerName`, and scopes results to the signed-in seller. The read model contains the order and shipment statuses, carrier, tracking number, and the fields displayed in the order list.

The Order Service records pending dashboard events in the same MongoDB writes as order and shipment changes. A background projection applies the latest pending snapshot for each document, including `OrderCreated` and `ShipmentStatusChanged`. Order and shipment revisions prevent duplicate or older snapshots from overriding newer fields. Existing orders are backfilled on startup, and pending writes survive an API restart.

CQRS is useful when reads need a different shape or scale from writes, and the application can tolerate brief staleness. Event sourcing stores the complete event history as the source of truth and reconstructs state by replaying it. ShipHub keeps orders and shipments as authoritative documents. Its tracking log records carrier events for auditing and deduplication. The dashboard projection can coalesce intermediate updates.

### Observe projection lag locally

1. Create an order, generate its label and manifest, and wait for `GET /dashboard/orders` to show `Manifested`.
2. Restart the Order API with `PROJECTION_DELAY_MS=5000`. For Docker Compose, run `PROJECTION_DELAY_MS=5000 docker compose up -d --no-deps api`.
3. Mark the shipment picked up using the UI or `PATCH /api/v1/orders/:id/shipment/status` with `{"status":"PickedUp"}`. Immediately query the dashboard with the seller token and scrape `/metrics` twice during the delay.

   ```sh
   curl -s -H "Authorization: Bearer $SELLER_TOKEN" http://localhost:4000/dashboard/orders
   curl -s http://localhost:4000/metrics | grep '^shiphub_projection_lag_seconds '
   ```

4. Restart with `PROJECTION_DELAY_MS=0` to remove the artificial delay. After projection, the dashboard shows `PickedUp` and the lag gauge returns to `0`.
5. In Jaeger, look for `dashboard.projection.apply` under `order-service`. The span includes the event type, source revision, and measured lag. The lag gauge reports the age in seconds of the oldest pending change observed by the worker.

## Order search

Use `GET /search/orders` with a seller or admin bearer token. The same handler is available at `/api/v1/search/orders` and `/api/v1/orders/search/orders`.

- MongoDB filters support `status`, shipment `carrier` code, exact `trackingNumber`, and inclusive UTC shipment dates `dateFrom` and `dateTo` in `YYYY-MM-DD` format. Carrier and tracking filters match orders with a shipment record. The existing `customerName` substring filter is also available.
- Supply `q` for typo-tolerant search across customer and product names. Include the optional `productName` field in order create or update requests to make new product names searchable. Existing orders are still searchable by customer name.
- Use `page` and `limit` for pagination. Filter-only results sort by newest shipment date and order ID. Free-text results sort by relevance and paginate matching, authorized orders within the first 1,000 ranked candidates. Admins can supply `sellerId`; seller requests always use the account from the bearer token.

Generate the local PostgreSQL TLS files as shown below, then start the local OpenSearch container and enable it for the Compose API with the local override. The override binds OpenSearch to loopback and disables its security plugin for development.

```sh
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d --build opensearch api
curl -fsS http://127.0.0.1:9200/_cluster/health
curl -fsS --get http://localhost:4000/search/orders \
  -H "Authorization: Bearer $SELLER_TOKEN" --data-urlencode "q=ketle"
```

For a host-run API, start only `opensearch` with the same Compose files and set `OPENSEARCH_URL=http://127.0.0.1:9200` before starting the API. With no OpenSearch URL configured, MongoDB filters are available and requests with `q` return HTTP 503. If OpenSearch is down, indexing retries in the background and pending changes stay in MongoDB.

To observe lag, restart the local API with `SEARCH_INDEX_DELAY_MS=5000` and create orders. Sample `curl -fsS http://localhost:4000/metrics | grep '^shiphub_search_index_lag_seconds '` each second. The gauge measures the age of the oldest pending search change through the OpenSearch refresh. It returns to zero when the backlog clears. The **Order search indexing lag** panel in Grafana charts the same metric. For Grafana sampling at the default 15-second scrape interval, use a delay of at least 20 seconds for the exercise and restore `SEARCH_INDEX_DELAY_MS=0` afterward.

See the [order search ADR](./docs/iteration-9.md#keep-opensearch-local-for-order-search) for the production decision and [recorded order search evidence](./docs/iteration-9.md#day-39-order-search) for API output and execution plans.

## Requirements

- Node.js 22.12 or newer for the full stack, matching the Node.js 22 line used in CI
- npm
- Docker and Docker Compose for the complete database-backed setup

## Run the complete stack with Docker Compose

Use Bash and OpenSSL 3 to create the local PostgreSQL CA and the certificates for the two database hostnames. Compose runs the API and Tracking Service in production mode and uses `sslmode=verify-full`. Each database receives its own key pair. The application containers mount the CA certificate.

```sh
test -f .env || cp .env.example .env
# Set ADMIN_EMAIL, ADMIN_PASSWORD, USER_ADMIN_API_KEY, JWT_SECRET,
# CARRIER_MOCK_API_KEY, CARRIER_WEBHOOK_SECRET, and INTERNAL_EVENT_SECRET.
# Set AWS_REGION, TRACKING_QUEUE_URL, TRACKING_DLQ_URL, and TRACKING_DOCUMENTS_BUCKET
# for an authorized sandbox. For the Compose UI, set CLIENT_ORIGIN to
# http://localhost:4000, or to the URL matching your API_PORT.
chmod 600 .env
bash infra/local/create-postgres-tls.sh
docker compose up --build
```

Open `http://localhost:4000` and sign in using `ADMIN_EMAIL` and `ADMIN_PASSWORD` from the local `.env`. The API bootstraps that Admin account on startup. Compose starts the Order API, Tracking Service, mock carrier, MongoDB, and separate Order and Tracking PostgreSQL databases. The tracking database and service ports are bound to loopback for local inspection; the services use private Compose networking. Database files use named volumes and remain after containers restart or are recreated. Set `TRACKING_DOCUMENTS_BUCKET` to the private S3 bucket created by the Iteration 7 infrastructure template. `USER_ADMIN_API_KEY` remains available for administrative API clients, while the web app uses the Admin JWT.

For an isolated test with local SQS and S3 emulation, use the [performance testing Compose override](infra/aws/deploy/runbooks/performance-testing.md#local-verification). Keep `.env` and generated credentials out of Git.

```sh
docker compose logs -f api
docker compose down
```

`docker compose down` keeps the database volumes. To delete the stored development data too, run `docker compose down -v`. The default PostgreSQL password is for local development only; set `POSTGRES_PASSWORD` in `.env` before using this setup outside a local machine.

See [docs/operations.md](./docs/operations.md) for the environment-variable reference, secret-file support, production-like setup, and Linux/container troubleshooting commands.

## Run the API and frontend locally

Install dependencies and configure the local database URLs:

```sh
npm ci
npm ci --prefix client
test -f .env || cp .env.example .env
test -f client/.env || cp client/.env.example client/.env
bash infra/local/create-postgres-tls.sh
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d mongo postgres tracking-postgres
npm run dev
```

In a second terminal, run the Tracking Service with `npm run start:tracking`. It consumes the configured SQS queue, uses the isolated tracking database, and needs access to the private bucket named by `TRACKING_DOCUMENTS_BUCKET`. For AWS setup and additional environment values, see [the Iteration 7 documentation](./docs/iteration-7.md#run-and-configure).

The API defaults to `http://localhost:4000`. Vite runs on `http://localhost:5173` and proxies `/api/v1` to the API. Set `CLIENT_ORIGIN=http://localhost:5173` for the default Vite setup. The API reads database URLs, secrets, and carrier settings from the root `.env`. Generate a 32-byte internal secret even for local API runs because the private callback listener uses it. PostgreSQL tables are created idempotently at API startup.

The local override publishes MongoDB and PostgreSQL only on loopback (`27018` and `5433`) so the host-run API can reach them. The normal `docker compose up --build` setup does not publish database ports. Keep the password in `DATABASE_URL` synchronized with `POSTGRES_PASSWORD`. PostgreSQL only applies `POSTGRES_PASSWORD` when its data volume is initialized; changing it later does not change the stored role password. To apply a new password to an existing local Compose database, run:

```sh
docker compose exec postgres psql -U shiphub -d shiphub \
  -c "ALTER ROLE shiphub WITH PASSWORD 'your-local-password';"
```

For local carrier calls, start the mock carrier in a second terminal after the API:

```sh
PORT=4010 SHIPHUB_WEBHOOK_URL=http://localhost:4000/api/v1/webhooks/carriers \
  node --env-file-if-exists=.env carrier-mock/server.js
```

The client uses a common email/password login. Admins see all orders and can create, edit, reassign, and delete eligible orders, manage sellers, and update order statuses. Sellers see only assigned orders and can edit their pending orders until a shipping label is generated. Order forms validate required fields and dates and show loading, retry, and empty states.

Then update the password in `DATABASE_URL` in `.env` to the same value and restart the API.

## Browser user flow

Use the Docker Compose setup above, or start the API, frontend, databases, and carrier mock locally. With the local setup, open `http://localhost:5173`; with Docker Compose, open `http://localhost:4000`. The Admin credentials come from `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env`.

1. Sign in as Admin. The Admin account is created automatically when the API starts.
2. Open **Sellers**, create a seller account with a name, email, business address, and temporary password, and assign an active carrier with configured rates. On first sign-in, the seller must replace the temporary password.
3. As Admin, choose **Create order**, select the active seller, enter the customer, origin, destination, shipment and delivery dates, package count, and weight, then submit. Or sign out, sign in as the seller, and create an order there; seller-created orders are assigned to that seller automatically.
4. Open an order to view its details. As the assigned seller, enter package dimensions, choose **Compare rates**, select a carrier service, and generate the shipping label. Create the manifest when the label is ready.
5. Record fulfilment milestones with **Mark picked up**, **Mark in transit**, and the applicable delivery action, or let the carrier webhook update tracking. Use **Refresh tracking** to reload shipment details. Live order updates appear while connected.
6. Use **Sign out** to switch roles. Admins can view and manage all orders and seller accounts; sellers only see and fulfil orders assigned to their account.

The Order Service calculates rates from PostgreSQL. The mock carrier starts with the stack and provides availability checks and label generation. The existing [manual API flow](#seller-authentication-and-shipping) documents how to exercise the same seller and carrier journey with `curl`.

## Configure carrier services and shipping rates

1. As an admin, open **Carriers** and add a carrier. The form opens in edit mode after saving.
2. Under **Carrier services**, add two services with distinct names and codes. Assign the carrier to a seller.
3. Open **Rate configuration** for the carrier, add a configuration for each service, and set its prices and effective dates.
4. As the assigned seller, open a pending order and compare rates. Change one service price as the admin, then compare rates again as the seller. The new quote is available immediately. A previous unselected quote ID returns `409 RATE_UNAVAILABLE` after its rate changes. A quote already selected on the order keeps its original amount.

Comparison quotes are cached in Redis for 60 seconds using a key scoped to the seller, order, carrier, service, rate configuration, and revision. Carrier, service, rate, and seller-assignment changes invalidate affected entries. The API still checks the current PostgreSQL catalog before using Redis, and rate selection recalculates from PostgreSQL. Only the selected price is saved on the order. If Redis is unavailable, comparisons continue using PostgreSQL. Compose starts Redis on its private network. For a host-run API, set `REDIS_URL` to an available Redis instance.

The admin JWT endpoints are `GET/POST /api/v1/carriers/:id/services` and `PATCH /api/v1/carriers/:id/services/:serviceId`. Pricing continues to use `/api/v1/carriers/:id/rate-card/configurations`. Choose a service by ID when saving a configuration. The existing revision check, slab pricing, and history remain available.

App startup with migrations enabled and the one-off deployment migration both run the one-time catalog import. It copies existing MongoDB rate configurations and history, then imports the previous simulator defaults with their original pricing coefficients. PostgreSQL commits the import and its migration record together. Pause rate edits in the old application during the import and resume after the upgraded API is live. Later starts use the editable PostgreSQL catalog. Order and shipment price snapshots in MongoDB continue to record the amount agreed at selection.

## Tests and CI

The project uses Jest for API/service tests, Node's test runner for the carrier simulator, and Supertest for HTTP boundaries. Unit tests cover order validation/idempotency, rate selection, shipment transitions, and webhook behavior. API tests cover authentication, authorization, invalid requests, and error responses. The shipping E2E test starts the actual carrier mock process and uses isolated in-memory ShipHub repositories to verify order creation → quote retrieval → rate selection → label generation → signed tracking. The Tracking Service integration test sends a versioned event through the private Order Service HTTP callback, simulates a downstream outage and retry, and checks correlation IDs in both services' logs. It uses in-memory database and S3 adapters; real AWS SQS/S3 and database integration tests require the configured sandbox. Database integration tests run against dedicated test databases and verify MongoDB persistence and PostgreSQL seller/carrier operations.

```sh
npm ci
npm ci --prefix client
npm run lint
npm run build
npm test
npm run test:tracking-integration
npm run test:carrier
bash infra/aws/deploy/tests/test-rollout.sh
node --test infra/aws/deploy/tests/*.mjs
node infra/aws/deploy/observability/check-runbook.mjs
```

The runbook checker uses the AWS CLI and Docker Compose help commands. It checks alarm-to-runbook links and command names locally.

To run the real database boundary tests locally, start isolated services and set the two test-only URLs. Do not point these variables at development or production databases; the Mongo test drops its selected database.

```sh
bash infra/local/create-postgres-tls.sh
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d mongo postgres
docker compose exec postgres psql -U shiphub -d postgres -c 'CREATE DATABASE shiphub_test;'
export TEST_MONGODB_URI=mongodb://127.0.0.1:27018/shiphub_test
export TEST_DATABASE_URL=postgresql://shiphub:shiphub_local@127.0.0.1:5433/shiphub_test
DATABASE_URL="$TEST_DATABASE_URL" npm run validate:migrations
npm test
```

`npm run test:e2e` runs only the shipping workflow. `npm run test:api` runs only the order API suite. `npm run test:tracking-integration` runs the cross-service callback and retry check. [CI](.github/workflows/ci.yml) runs lint, the frontend build, deployment and runbook checks, PostgreSQL schema validation, Jest, and carrier tests. CI uses disposable MongoDB, PostgreSQL, and Redis services and test-only credentials.

PostgreSQL currently uses the idempotent `server/db/postgres-schema.sql` baseline during startup rather than versioned migration files. `npm run validate:migrations` applies it inside a transaction, verifies rollback leaves no tables, then applies it twice and checks the UUID foreign-key type. CI runs this against its disposable PostgreSQL database. For a future versioned migration, add explicit forward and down scripts and test both against a fresh disposable database before deployment; back up persistent data before applying any destructive down migration.

See [docs/iteration-5-review.md](./docs/iteration-5-review.md) for the code-review findings corrected in this iteration.

## REST API

All API routes use the `/api/v1` prefix. JSON errors have a consistent shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Order details are invalid.",
    "details": ["customerName is required and must be a non-empty string."]
  }
}
```

### Orders (MongoDB)

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/v1/orders?page=1&pageSize=10&customerName=Acme` | Paginated orders; customer search is optional and case-insensitive |
| `POST` | `/api/v1/orders` | Create an order; Admins provide `sellerId`, Sellers are assigned automatically |
| `GET` | `/api/v1/orders/:id` | Get one order |
| `PATCH` | `/api/v1/orders/:id/status` | Apply a valid order-status transition (`Pending`, `In Transit`, `Delivered`, `Cancelled`) |
| `PUT` | `/api/v1/orders/:id` | Edit a pending order before label generation as an Admin or the assigned seller |
| `PATCH` | `/api/v1/orders/:id/seller` | Admin-only assignment to an active seller |
| `DELETE` | `/api/v1/orders/:id` | Admin-only deletion of an eligible pending order |

Every order route requires a valid role JWT. Sellers receive only their own orders and can create orders assigned automatically to their account; Admins can view all orders and create orders for active sellers. Admins and assigned sellers can edit pending order details until the carrier label is saved. Changes to origin, destination, package count, or weight clear the selected quote so it can be recalculated. A saved label blocks further details edits and remains available in shipment fulfilment. Sellers can generate a label and manifest for an owned order, then record pickup and delivery milestones; carrier webhooks can also update tracking. Admins can manage order status. Reassignment and deletion remain Admin actions and require a pending order without a selected carrier rate. `page` defaults to `1`; `pageSize` defaults to `10` and is limited to `100`. The list response includes order records and page totals:

```json
{
  "data": [],
  "pagination": {
    "page": 1,
    "pageSize": 10,
    "totalRecords": 0,
    "totalPages": 0
  }
}
```

Search with `customerName` to find partial customer-name matches. The search is case-insensitive and keeps the same pagination metadata. Update an order's status with:

```sh
curl -X PATCH http://localhost:4000/api/v1/orders/ORDER_ID/status \
  -H 'Authorization: Bearer SELLER_JWT' \
  -H 'Content-Type: application/json' \
  -d '{"status":"In Transit"}'
```

Valid order statuses are `Pending`, `In Transit`, `Delivered`, and `Cancelled`; only valid state transitions are accepted. Invalid order IDs or status values return `400`, invalid transitions return `409`, and an order that does not exist or belongs to another seller returns `404`.

### Seller authentication and shipping

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/api/v1/sellers` | Create a seller and linked login account with admin authorization |
| `POST` | `/api/v1/auth/login` | Exchange encrypted credentials for an access token or seller password-change token |
| `POST` | `/api/v1/auth/password/change` | Replace a temporary seller password |
| `GET` | `/api/v1/auth/me` | Return the authenticated account and role |
| `POST` | `/api/v1/orders/:id/rates` | Compare carrier rates for package dimensions |
| `POST` | `/api/v1/orders/:id/rate` | Select a currently available rate |
| `GET` | `/api/v1/orders/:id/shipment` | Retrieve label and tracking details |
| `POST` | `/api/v1/orders/:id/shipments/labels` | Generate a label for the selected rate |
| `POST` | `/api/v1/orders/:id/shipments/manifest` | Create a manifest for the generated label |
| `PATCH` | `/api/v1/orders/:id/shipment/status` | Manually record pickup and delivery milestones |
| `POST` | `/api/v1/webhooks/carriers/:carrierCode` | Receive an HMAC-signed carrier tracking event |

The Admin account is bootstrapped from `ADMIN_EMAIL` and `ADMIN_PASSWORD`. An admin creates a PostgreSQL seller and a linked MongoDB login from the Admin dashboard or through `POST /api/v1/sellers` with `name`, `email`, and a temporary `password` of 8–128 characters. The request can also include an `address`. New sellers must replace the temporary password on first sign-in. Admins can issue a replacement temporary password through the seller update API.

An Admin or a seller who has completed setup receives `{ "user": ..., "token": ... }` on login. The UI stores that access token in session storage and opens the role dashboard. A seller with a temporary password receives `{ "user": ..., "passwordChangeToken": ... }` on login. The 15-minute token only authorizes password setup. Sellers enter and confirm a new passphrase of at least 15 characters and sign in again after saving. Sellers can create orders for their own accounts. Orders without seller ownership remain inaccessible through seller-scoped APIs until assigned by an administrator.

The web page includes the login public key, so submitting the form makes a single request to `POST /api/v1/auth/login`. API clients can obtain the Base64-encoded SPKI public key from the `X-ShipHub-Login-Key` header on `HEAD /` and reuse it until the key changes. Generate `sentAt` as the current Unix timestamp in milliseconds and encrypt the UTF-16LE password with RSA-OAEP using SHA-256 and the UTF-8 encoding of `JSON.stringify([sentAt, email])` as the label. Send `{ "email": "...", "sentAt": 0, "encryptedPassword": "..." }` with the actual timestamp and the ciphertext in standard Base64. Encrypt again on each attempt. The API rejects timestamps more than two minutes old or more than 30 seconds ahead and rejects reused ciphertext. Serve the UI and API over HTTPS outside localhost.

Hosted API tasks share `LOGIN_PRIVATE_KEY`, a 3072-bit RSA private key in PEM format, and `REDIS_URL`. Redis records each accepted login envelope once across the API instances. If the replay store is unavailable, sign-in returns HTTP 503. A single local API can generate a temporary key and keep its replay records in memory.

For password setup, send the password-change token as the bearer token to `POST /api/v1/auth/password/change`. Use the same RSA-OAEP password encoding with labels `JSON.stringify([token, "new-password"])` and `JSON.stringify([token, "confirm-password"])` for the `encryptedPassword` and `encryptedConfirmation` fields respectively. HTTP 204 means the new password is saved and the temporary credentials have been invalidated.

Set `TRUST_PROXY_HOPS` to the number of forwarding proxies on the API path. Use `0` for a direct local API, `1` for an ALB, and `2` for CloudFront plus an ALB. Use the same ingress path for all callers of the public API when trusting forwarded IPs. The lab sets this value from the foundation outputs.

Login allows 10 attempts per normalized email and 100 per IP in 15 minutes. Admin seller creation and password changes have independent limits. Authentication counters use `REDIS_URL` when Redis is available and fall back to per-process counters during an outage.

Rate and rate-selection requests take dimensions in centimeters, each greater than `0` and at most `300`:

```json
{
  "dimensions": {
    "lengthCm": 30,
    "widthCm": 20,
    "heightCm": 10
  }
}
```

Rate selection includes the returned `rateId` and the same dimensions. Labels are idempotent per order: repeating a label request returns the existing shipment. The mock carrier is reachable locally at `http://localhost:4010`; it requires `X-Api-Key: <CARRIER_MOCK_API_KEY>` for its API. To simulate a tracking event after label creation, POST to `/events` with `carrierCode`, the returned `trackingNumber`, and an `eventType` such as `PICKED_UP`, `IN_TRANSIT`, `OUT_FOR_DELIVERY`, or `DELIVERED`. Delivery is asynchronous and retries temporary failures with backoff. The ShipHub webhook verifies `X-Carrier-Signature` over the exact request body, rejects invalid transitions, and ignores duplicate event IDs.

For the manual seller and carrier check, sign in as Admin in the web app. Read the token from the browser's Session Storage entry `shiphub.accessToken`. Use an active mock carrier with configured rates. After creating the seller, sign in with the temporary password, set a new password, and sign in again to read the seller's access token from the same entry. Keep these test credentials out of shared output.

```sh
export API=http://localhost:4000
export CARRIER=http://localhost:4010
export CARRIER_MOCK_API_KEY='the-value-from-.env'
export ADMIN_JWT='paste-the-admin-token-here'
export CARRIER_ID='paste-the-active-carrier-id-here'
export SHIPMENT_DATE='YYYY-MM-DD'
export ESTIMATED_DELIVERY='YYYY-MM-DD'

# Create a seller login as Admin; copy its id into SELLER_ID.
curl -sS "$API/api/v1/sellers" \
  -H "Authorization: Bearer $ADMIN_JWT" \
  -H 'Content-Type: application/json' \
  -d "{\"name\":\"Test Seller\",\"email\":\"seller@example.com\",\"password\":\"replace-with-a-test-password\",\"carrierIds\":[\"$CARRIER_ID\"]}"
export SELLER_ID='paste-the-returned-seller-id-here'

export SELLER_TOKEN='paste-the-seller-token-here'

# Admin creates and assigns the order. Copy its id into ORDER_ID.
curl -sS "$API/api/v1/orders" \
  -H "Authorization: Bearer $ADMIN_JWT" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: manual-shipping-check-001' \
  -d "{\"sellerId\":\"$SELLER_ID\",\"customerName\":\"Acme Goods\",\"origin\":\"Austin, TX\",\"destination\":\"Dallas, TX\",\"shipmentDate\":\"$SHIPMENT_DATE\",\"estimatedDelivery\":\"$ESTIMATED_DELIVERY\",\"packageCount\":1,\"weightKg\":2}"
export ORDER_ID='paste-the-returned-order-id-here'

# Compare quotes, then copy one returned rateId into RATE_ID.
curl -sS -X POST "$API/api/v1/orders/$ORDER_ID/rates" \
  -H "Authorization: Bearer $SELLER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"dimensions":{"lengthCm":30,"widthCm":20,"heightCm":10}}'
export RATE_ID='paste-a-returned-rate-id-here'

# Select the quote and create the label.
curl -sS -X POST "$API/api/v1/orders/$ORDER_ID/rate" \
  -H "Authorization: Bearer $SELLER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"rateId\":\"$RATE_ID\",\"dimensions\":{\"lengthCm\":30,\"widthCm\":20,\"heightCm\":10}}"
curl -sS -X POST "$API/api/v1/orders/$ORDER_ID/shipments/labels" \
  -H "Authorization: Bearer $SELLER_TOKEN" \
  -H 'Content-Type: application/json' -d '{}'
export TRACKING_NUMBER='paste-the-returned-tracking-number-here'

# Simulate carrier updates; refresh the order's shipment panel to see them.
curl -sS -X POST "$CARRIER/events" \
  -H "X-Api-Key: $CARRIER_MOCK_API_KEY" \
  -H 'Content-Type: application/json' \
  -d "{\"carrierCode\":\"paste-the-label-carrier-code-here\",\"trackingNumber\":\"$TRACKING_NUMBER\",\"eventType\":\"PICKED_UP\"}"
curl -sS "$API/api/v1/orders/$ORDER_ID/shipment" \
  -H "Authorization: Bearer $SELLER_TOKEN"
```

### GraphQL

The GraphQL endpoint is `POST /graphql` on the same API server (including the API container in Docker Compose). It runs alongside REST and reads and writes through the same order, seller, and user services, so changes appear through either API. Orders and users are stored in MongoDB; sellers are read from PostgreSQL. Orders are scoped to their owning seller. Passwords and internal idempotency metadata are never part of the schema.

Send a JSON body containing `query` and, optionally, `variables` and `operationName`:

```sh
curl http://localhost:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer SELLER_JWT' \
  -d '{
    "query": "query Orders($page: Int!, $pageSize: Int!) { orders(page: $page, pageSize: $pageSize) { data { id orderNumber customerName status } pagination { page totalPages totalRecords } } }",
    "variables": { "page": 1, "pageSize": 10 }
  }'
```

The GraphQL implementation is split into `server/graphql/schema.graphql`, `index.js`, `resolvers.js`, and `loaders.js`. The schema provides role-authenticated `orders(page, pageSize, customerName)` and `order(id)` queries: sellers see only their own orders and Admins see all orders. An order includes its `sellerId` and a batched, request-scoped `seller` relationship. Query depth is limited to five. Seller-reference queries and user operations require an Admin JWT (the legacy `USER_ADMIN_API_KEY` is also accepted). `createOrder(input, sellerId, idempotencyKey)` is Admin-only and assigns the order to an active seller. `updateOrderStatus(id, status)` reuses the REST business logic; seller tokens remain owner-scoped.

```graphql
mutation CreateOrder($input: CreateOrderInput!, $sellerId: ID!) {
  createOrder(input: $input, sellerId: $sellerId, idempotencyKey: "admin-order-001") {
    id
    orderNumber
    status
  }
}
```

For an Admin seller query:

```sh
curl -sS http://localhost:4000/graphql \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_JWT" \
  -d '{"query":"{ sellers { id name email carrierName } }"}'
```

Provide the order input fields `customerName`, `origin`, `destination`, `shipmentDate`, `estimatedDelivery`, `packageCount`, and `weightKg`. Dates use `YYYY-MM-DD`. GraphQL errors include a safe message and a machine-readable `extensions.code`; invalid IDs, validation failures, and missing records use the same service-level errors as REST. The endpoint accepts GraphQL operations over JSON POST requests.

User, seller-reference, and carrier-reference administration requires an Admin JWT. The legacy `USER_ADMIN_API_KEY` is also accepted by these APIs for existing integrations. User writes only accept approved fields, password hashes are never returned, and passwords are stored with bcrypt (legacy scrypt hashes are upgraded on successful login).

Manual user-flow check (after signing in as Admin and setting `ADMIN_JWT` to the returned token):

```sh
export ADMIN_JWT='paste-the-admin-token-here'

# Create a user using GraphQL.
curl -sS http://localhost:4000/graphql \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_JWT" \
  -d '{
    "query": "mutation CreateUser($input: CreateUserInput!) { createUser(input: $input) { id name email role } }",
    "variables": {
      "input": {
        "name": "Test Seller",
        "email": "seller@example.com",
        "password": "replace-with-a-test-password"
      }
    }
  }'

# List users via REST; the new GraphQL-created user should appear.
curl -sS 'http://localhost:4000/api/v1/users?page=1&pageSize=10' \
  -H "Authorization: Bearer $ADMIN_JWT"

# Query users via GraphQL; no password field exists in the schema.
curl -sS http://localhost:4000/graphql \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_JWT" \
  -d '{"query":"{ users { data { id name email role } pagination { totalRecords } } }"}'
```

Copy the returned `id` to check `user(id: "...")`, `updateUser(id: "...", input: { name: "Updated Seller" })`, and `deleteUser(id: "...")`. The same records are shared with `GET`, `PATCH`, and `DELETE /api/v1/users/:id`. Delete the test record before repeating creation, or change its email. Repeat a user query without the bearer header to verify it is rejected.

Create an order with a seller JWT and an idempotency key. Repeating the same request with the same key returns the original order (`200` rather than `201`); reusing the key with different order details returns `409`.

```sh
curl -X POST http://localhost:4000/api/v1/orders \
  -H 'Authorization: Bearer SELLER_JWT' \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: web-checkout-2026-001' \
  -d '{
    "customerName": "Acme Goods",
    "origin": "Austin, TX",
    "destination": "Dallas, TX",
    "shipmentDate": "2026-12-10",
    "estimatedDelivery": "2026-12-12",
    "packageCount": 3,
    "weightKg": 12.5
  }'
```

The idempotency key is optional for API callers, but clients should send one for safe retries. Required order fields are customer name, origin, destination, shipment date, estimated delivery, package count and weight. Dates use `YYYY-MM-DD`; delivery cannot precede shipment. New orders start as `Pending`. Invalid input/IDs return `400`; missing orders return `404`.

### User administration (MongoDB)

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/v1/users?page=1&pageSize=10` | List users |
| `POST` | `/api/v1/users` | Create a user |
| `GET` | `/api/v1/users/:id` | Retrieve a user |
| `PATCH` | `/api/v1/users/:id` | Update name, email, or password |
| `DELETE` | `/api/v1/users/:id` | Remove a user |

Every user, seller-reference, and carrier-reference endpoint requires Admin authorization. User password hashes are never returned. Seller account creation through `/api/v1/sellers` accepts a password and creates both the PostgreSQL seller and linked MongoDB login. Seller accounts can be deactivated with `PATCH /api/v1/sellers/:id` and `{"isActive":false}`; deactivated users cannot log in or use existing JWTs.

### Sellers and carriers (PostgreSQL)

| Method | Path | Description |
| --- | --- | --- |
| `GET` / `POST` | `/api/v1/sellers` | List / create sellers |
| `GET` / `PATCH` / `DELETE` | `/api/v1/sellers/:id` | Retrieve / update / remove a seller |
| `GET` / `POST` | `/api/v1/carriers` | List / create carriers |
| `GET` / `PATCH` / `DELETE` | `/api/v1/carriers/:id` | Retrieve / update / remove a carrier |

Seller-account creation requires `name`, `email`, and `password`; `address` and a nullable `carrierId` are optional. It creates a PostgreSQL seller and linked MongoDB login. A seller without a login can still be created by omitting `password` for legacy integrations. The seller list reports account status from the linked MongoDB user when one exists; otherwise it uses the PostgreSQL seller's `is_active` value. Order creation and reassignment use the same precedence, so imported active sellers without login accounts can be selected and assigned. Those sellers still need a linked MongoDB account before they can sign in. Deleting a linked seller through the API deactivates the login rather than removing the reference row. Carrier creation requires `name`; `contactEmail` and `phone` are optional. Emails and carrier names are unique. A seller can reference a preferred carrier; deleting a carrier clears that reference. Seller reads join carrier names, and carrier lists group sellers to return a `sellerCount`.

There is no CSV import endpoint. The seller API and order records use UUID seller IDs; a CSV with numeric IDs (for example, `1`–`5`) must be imported with a UUID mapping before those values can be used as API seller IDs or assigned to orders. The `is_active` field should be imported as a PostgreSQL boolean. CSV columns that are not part of the seller API, such as `seller_code`, `city`, and `pickup_pincode`, are not imported or returned by this API.

Example seller request:

```sh
curl -X POST http://localhost:4000/api/v1/sellers \
  -H 'Authorization: Bearer USER_ADMIN_API_KEY' \
  -H 'Content-Type: application/json' \
  -d '{"name":"Acme Goods","email":"sales@acme.example","address":"Austin, TX"}'
```

Unique-value conflicts return `409`; malformed records or identifiers return `400`; missing resources return `404`.

### Database choices

Orders are document-shaped, change as tracking and shipment details grow, and are queried as complete shipment records, so MongoDB/Mongoose provides a natural fit. Sellers and carriers are structured reference records with uniqueness constraints and a seller-to-carrier relationship; PostgreSQL provides relational integrity and supports joined and grouped views for that data.

## Docker image

Compose is the recommended setup because the API expects both databases. To build the backend/frontend image by itself:

```sh
docker build -t shiphub-api .
```

The image includes the Order API and Tracking Service runtimes, production dependencies, and built frontend, but no database or `.env` file. Configure the service database URLs, SQS queue, AWS region, and private document bucket when running it independently.

## Tracking events and live updates

Iteration 7 splits tracking event processing and document storage from the Order API. The service boundary, versioned messages, private S3 storage, IAM resources, trade-offs, and cross-service failure test are documented in the [Iteration 7 documentation](docs/iteration-7.md). Iteration 6's SQS and Socket.IO background is in [docs/iteration-6-architecture.md](docs/iteration-6-architecture.md). Deploy the queue, roles, and private bucket from `infra/aws/tracking-events.yml`; Docker Compose does not create AWS resources.

Iteration 8's original observability design is described in [docs/iteration-8-observability.md](docs/iteration-8-observability.md).

## Frontend structure and configuration

The React/Vite app starts in `client/src/main.tsx`; `App.tsx` handles seller session state, order listing, and order details. REST request functions live in `client/src/api/`; seller sign-in and fulfilment UI components live in `client/src/components/`; shared order types are in `client/src/types/order.ts`, and styles are in `client/src/App.css` and `client/src/index.css`.

Run the frontend on its own with `npm ci --prefix client` and `npm run dev --prefix client`. The Vite proxy uses `API_PROXY_TARGET` from `client/.env` when set; otherwise it uses the API `PORT` from the workspace `.env` (default `4000`). `VITE_API_BASE_URL` is only needed when the browser must call a different public API origin. The API's `CLIENT_ORIGIN` must allow the frontend origin for cross-origin requests. Admins create and deactivate seller accounts from the Sellers tab; the common login redirects each role into the same application shell with role-appropriate controls.

Vite adds the login key when serving the page in development. Point `API_PROXY_TARGET` and any `VITE_API_BASE_URL` at the same API instance. For the production build, the Express app adds the key when it serves the page.

## Local API smoke check

With the Compose stack running on the default port, check dependency readiness and retrieve a page of orders with a valid seller token. See [Tests and CI](#tests-and-ci) for automated and database-backed checks.

```sh
curl -fsS http://localhost:4000/health/ready
curl -fsS 'http://localhost:4000/api/v1/orders?page=1&pageSize=10' \
  -H "Authorization: Bearer $SELLER_TOKEN"
```
