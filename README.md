# ShipHub Shipping Management

ShipHub is a domestic shipping portal for sellers and administrators. Sellers create orders, compare configured carrier rates, print labels and manifests, and follow shipment progress. Administrators manage sellers, assignments, carrier services, and rate configurations. The included Carrier Mock provides a test transport for labels and signed tracking events.

| Start here | What it covers |
| --- | --- |
| [Local setup](#local-setup) | Run the application with Docker Compose or develop with a host-run API and Vite |
| [Browser workflows](#browser-workflows) | Seller onboarding, orders, carriers, fulfilment, and bulk operations |
| [Architecture](docs/architecture.md) | System diagrams, data ownership, API inventory, security, and AWS infrastructure |
| [Operations runbook](docs/RUNBOOK.md) | Diagnostics, recovery, dashboards, and routine jobs |
| [AWS deployment runbook](infra/aws/deploy/runbooks/deployment.md#deployment-runbook) | Provisioning, release prerequisites, and teardown |

## Technology stack

| Technology | Where ShipHub uses it |
| --- | --- |
| React, TypeScript, Vite, and CSS | The browser app in `client/`. Vite serves local development and builds the assets Express serves in production. |
| Node.js, Express, and GraphQL | The Order API in `server/` serves REST and GraphQL. The Tracking Service runs independently in `tracking-service/`. |
| MongoDB and Mongoose | Orders, shipments, accounts, seller products, bulk jobs, integration credentials, webhook delivery records, and the seller dashboard projection. |
| PostgreSQL and `pg` | Relational seller and carrier configuration, including assignments, services, rates, and revision history. Tracking uses a separate PostgreSQL database for its event ledger and document index. |
| Redis and Socket.IO | Redis shares hosted login replay claims, authentication counters, rate quote cache entries, and live event fan-out. Socket.IO delivers scoped updates to the dashboard. |
| OpenSearch | Optional fuzzy search across customer and product names. Standard filters, including partial customer-name matches, query MongoDB. |
| SQS and S3 | Queues decouple tracking and bulk jobs. Private buckets store shipment documents and bulk uploads. LocalStack emulates these services for local workflows. |
| OpenTelemetry, Prometheus, Jaeger, and Grafana | Local traces, metrics, and dashboards. The AWS lab sends service telemetry to CloudWatch and X-Ray. |

## Local setup

Use Node.js 22, npm, Docker Compose, Bash, and OpenSSL 3. CI uses the Node.js 22 line. Keep local environment files, database URLs, API credentials, and generated certificates out of Git.

### Run the complete stack with Docker Compose

1. Copy `.env.example` to `.env` if the file does not already exist. Configure the bootstrap `ADMIN_EMAIL` and `ADMIN_PASSWORD`, `USER_ADMIN_API_KEY`, `JWT_SECRET`, `POSTGRES_PASSWORD`, `CARRIER_MOCK_API_KEY`, `CARRIER_WEBHOOK_SECRET`, and `INTERNAL_EVENT_SECRET`.
2. Set `CLIENT_ORIGIN=http://localhost:4000` for the default Compose UI. The base stack expects queue URLs and a document bucket from an authorized sandbox, plus the region and credentials needed to reach them. Follow the [configuration guide](docs/operations.md) for environment variables.
3. Generate the local PostgreSQL certificates and start the stack.

```sh
chmod 600 .env
bash infra/local/create-postgres-tls.sh
docker compose up -d --build
curl -fsS http://localhost:4000/health/ready
```

Open [localhost:4000](http://localhost:4000) and sign in with the bootstrap Admin account. Compose starts the API, Carrier Mock, Tracking Service, MongoDB, separate order and tracking PostgreSQL databases, Redis, and the local observability tools. The two PostgreSQL clients verify their server certificates and hostnames using the generated CA. `docker compose down` stops the stack and preserves its named data volumes.

For an isolated SQS and S3 setup, use the performance overlay with LocalStack. Keep the required Compose variables set so the base file can interpolate them.

```sh
docker compose -p shiphub-local -f docker-compose.yml -f infra/aws/deploy/load/compose.yml \
  up -d --build api bulk-worker tracking-service redis
```

The overlay serves the UI at [127.0.0.1:4400](http://127.0.0.1:4400). See the [LocalStack verification guide](infra/aws/deploy/runbooks/performance-testing.md#local-verification).

### Run the API and frontend locally

```sh
npm ci
npm ci --prefix client
bash infra/local/create-postgres-tls.sh
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d mongo postgres tracking-postgres
npm run dev
```

Set the host-run API's `MONGODB_URI` and `DATABASE_URL` to your local instances. The development Compose override publishes MongoDB at `127.0.0.1:27018` and the order PostgreSQL database at `127.0.0.1:5433` by default. Set `CLIENT_ORIGIN=http://localhost:5173` on the API and `VITE_API_BASE_URL=http://localhost:4000` for the Vite frontend to reach `/graphql`. Vite forwards `/api/v1` and `/socket.io` to `API_PROXY_TARGET` when set, or to the workspace API port. Keep the proxy and browser API URL pointed at the same API so the login key and credential exchange agree. The production frontend normally uses the same origin as the API.

Run the Carrier Mock on port `4010` for host-run rate and label requests. Configure its webhook base URL to reach `/api/v1/webhooks/carriers` on the Order API. Run `npm run start:tracking` with the tracking database, queue, document bucket, and private callback settings when you need the full tracking and document flow.

### Optional development services

- **Free-text search.** Add the local Compose override and start `opensearch` and `api`. The development container exposes OpenSearch on loopback port `9200` by default. A host-run API can set `OPENSEARCH_URL=http://127.0.0.1:9200`.
- **Bulk jobs in the Vite workflow.** Start `docker compose -p shiphub-dev-bulk -f infra/local/bulk-compose.yml up -d --wait localstack` and set `BULK_LOCALSTACK_URL=http://127.0.0.1:4566` for the host-run development API. This enables the bulk consumer in that process and leaves the tracking queue configured separately.

## Browser workflows

1. **Provision the seller.** Sign in as Admin and use **Sellers** to create a linked login with a temporary password, set business categories as applicable, and assign active carriers. The seller replaces the temporary password before signing in with a normal session.
2. **Configure shipping.** Use the Admin **Carriers** tab to manage services, effective domestic rates, and rate revisions. Sellers see read-only cards for their assigned active carriers, with a count, search, and expandable summaries of active services, delivery times, weight limits, and currencies.
3. **Create a domestic order.** Select the seller's catalog product and quantity, enter sender and receiver addresses in the same country, and supply shipment dates, package count, weight, and dimensions. Admins choose the seller, and sellers use their own account. New orders start as **Pending**. Historical cross-border orders remain viewable for tracking.
4. **Find and manage orders.** Use **Filters** for order status, shipment status, and source. The order management card shows status, assigned seller, and eligible actions. Admins can reassign or delete eligible pending orders. A shipping label locks edits, reassignment, and deletion.
5. **Fulfil and track.** Open a pending order, compare rates, select a quote, then generate and print the label. Generate a manifest before pickup where applicable. Record allowed milestones from the order or receive signed carrier webhook updates. The list and detail screens refresh through Socket.IO and retain polling as a fallback.
6. **Import, label, or integrate in bulk.** Upload CSV or JSON, review invalid rows, and confirm valid rows. For bulk labels, use selected quotes or explicitly choose the cheapest eligible rate policy. The seller's **Integrations** settings manage API keys and optional outbound webhooks.

The standalone service availability checker was retired. Quote comparison, bulk validation, and label generation use their own carrier eligibility checks. Public API keys offer `orders:read` and `orders:write`. [Public OpenAPI specification](client/public/openapi.yml)

## Order search and live updates

- `customerName=Chris` matches partial names such as Christopher through MongoDB. It works in REST and GraphQL order lists, the public order list, seller dashboard reads, and search with OpenSearch disabled.
- The dashboard search box sends `q` for fuzzy customer and product name matching in OpenSearch. An unconfigured or unavailable search index produces HTTP 503 for free-text requests. MongoDB rechecks ownership and business filters against the ranked candidates. The [API inventory](docs/architecture.md#api-inventory) lists the available filters.
- The seller dashboard reads the `order_status_view` projection. An order or shipment write records a pending projection update, and per-source revisions prevent an older update from replacing a newer state. Carrier callbacks update the projection before publishing a live notification.

### Observe projection lag locally

With a test shipment in **Manifested**, run the local API with `PROJECTION_DELAY_MS=5000` and use the manual **Mark picked up** action. Compare the order details with the seller dashboard response and watch the projection gauge while the background worker catches up.

```sh
curl -fsS -H "Authorization: Bearer $SELLER_TOKEN" http://localhost:4000/dashboard/orders
curl -fsS http://localhost:4000/metrics | grep '^shiphub_projection_lag_seconds '
```

Restore `PROJECTION_DELAY_MS=0` after the exercise. To observe search indexing separately, enable OpenSearch, set `SEARCH_INDEX_DELAY_MS`, create orders, and follow `shiphub_search_index_lag_seconds`.

## API conventions

Browser order workflows use session JWTs and GraphQL for operations such as creating and reading orders. Admin reference endpoints also support the configured legacy admin API key where the route permits it. Carrier rate and service administration uses an Admin JWT. External integrations use a separate seller API key. See the [API inventory](docs/architecture.md#api-inventory) for endpoint details and request examples.

When an admin adds a carrier, the backend saves a ShipHub tracking template under the configured `CLIENT_ORIGIN`. The template resolves to `/api/v1/tracking?trackingNumber={trackingNumber}`. Replace the placeholder with the encoded shipment tracking number and include a session bearer token. Sellers can look up only their own shipments. Existing carrier templates remain available to API clients.

### Indian address autocomplete

Sender, receiver and seller forms offer Mappls World address search. Enter at least three characters, then choose a suggestion to fill the available address parts. Enter apartment numbers or landmarks in Address line 2. You can always enter the address manually.

To enable search, create a publishable `mpk_` key in a free project in the [Mappls World developer console](https://developers.mappls.world/). Enable the `search` API group. Leave website origin and app bundle restrictions empty for this key because ShipHub calls Mappls from Node.js. Set `MAPPLS_WORLD_API_KEY` in the root server `.env`, then stop and restart `npm run dev:server` so Node reads the new value. For Compose, recreate the API container with `docker compose up -d api`. Keep the key out of `client/.env`, logs and source control. ShipHub caps use at 45,000 requests per month. [Mappls key restrictions](https://developers.mappls.world/docs/authentication) · [API and usage details](docs/architecture.md#mappls-world-address-search) · [AWS configuration](infra/aws/deploy/runbooks/deployment.md#optional-mappls-address-search)

If the form says Mappls is not configured, check that the server was restarted after adding the key. If Mappls rejects the key, check that the project has search access and that the key allows server-side requests. Search for a street or locality and select a suggestion. A city-only result may leave Address Line 1 and PIN empty.

For AWS, provision the API’s Mappls SecureString and release the API task with that binding. A working local `.env` does not configure ECS. The lab release detects the parameter automatically. [AWS setup and verification](infra/aws/deploy/runbooks/deployment.md#optional-mappls-address-search)

To verify locally, sign in, open Create order, search for a public street or locality, and choose a result. Check the populated fields and fill any missing values. Save an order, reopen its address in Edit, and verify that Address line 2 persists. Stop or disable the provider key and verify a manually entered Indian address with a six-digit PIN still saves. Automated tests mock Mappls to avoid spending quota.

Changing a password or disabling an account invalidates its existing browser tokens. An open Socket.IO connection checks account access again every 30 seconds. Tracking documents become available asynchronously after the shipment save. Use the [tracking recovery runbook](docs/RUNBOOK.md#tracking-dead-letter-queue) if a document event reaches the dead-letter queue.

For a safe create retry, send the same `Idempotency-Key` with the same normalized order and seller. REST returns HTTP 201 for a new order and HTTP 200 with `Idempotency-Replayed: true` for an accepted replay. Different sellers may use the same key. An order transfer preserves the original key scope, and the original seller cannot replay the transferred order to regain access.

## AWS deployment and observability

The CloudFormation lab runs on ECS Fargate in `ap-southeast-2`. Its default front door is CloudFront with a VPC origin backed by an internal ALB. The runbook also supports a public HTTPS ALB using ACM and Route 53. MongoDB and shared Redis are supplied externally. The lab provisions private RDS PostgreSQL, queues, document storage, and scoped AWS roles. To enable bulk imports and labels on an existing lab, run `bash infra/aws/deploy/lab.sh enable-bulk`. This adds two ECS workers, SQS queues and a private uploads bucket. Later releases update the workers if the bulk stack exists.

Update the tracking CloudFormation stack when releasing changes to `infra/aws/tracking-events.yml`. The ECS application rollout runs database migrations and rolls out tasks. The [production readiness checklist](docs/PRODUCTION-READINESS.md) covers the separate controls for a persistent deployment.

1. Follow the [deployment runbook](infra/aws/deploy/runbooks/deployment.md#deployment-runbook) to select the AWS account, configure the Budget alert and SSM prerequisites, and preserve a single `SHIPHUB_DEPLOY_STATE` directory.
2. Run `lab.sh preflight`, `foundation`, then `release` using the tested checkout SHA or the hash from `lab.sh snapshot`. The release script publishes immutable images, runs the one-off migration, and rolls out the services after migration succeeds.
3. Verify the **deployed** release SHA. With `IMAGE_SHA` unset, the verifier can detect the one local release record that matches all three ECS services in the selected foundation and MongoDB binding.

```sh
env -u IMAGE_SHA node infra/aws/deploy/verification/verify.mjs
```

Verification checks ECS revisions, public and private readiness, a synthetic order through delivery, and fresh CloudWatch logs, X-Ray traces, and metric evidence. It creates a test shipment. See the [verification and recovery runbook](infra/aws/deploy/runbooks/deployment-verification.md) for test-data handling, fault drills, state reuse, and teardown. See the [load-test guide](infra/aws/deploy/runbooks/performance-testing.md) for the isolated local k6 and Fargate workloads.

The separate [GitHub deployment workflow](.github/workflows/deploy.yml) runs for the latest tested `main` push when deployment is enabled. It uses GitHub OIDC and preconfigured AWS settings. [Architecture and rollout details](docs/architecture.md#aws-infrastructure-and-deployment)

The root [Dockerfile](Dockerfile) builds the browser assets and packages both the Order API and Tracking Service runtimes. Carrier Mock uses [its own image](carrier-mock/Dockerfile). Standalone containers need the database and service configuration normally supplied by Compose or ECS.

## Tests and CI

```sh
npm ci
npm ci --prefix client
npm run lint
npm run lint --prefix client
npm run build
npm test --prefix client
(cd client && npx playwright install chromium)
npm run test:e2e --prefix client
npm test
npm run test:carrier
node infra/aws/deploy/planning/plan.mjs check
node infra/aws/deploy/planning/prepare.mjs check
bash infra/aws/deploy/tests/test-rollout.sh
node --test infra/aws/deploy/tests/*.mjs
node infra/aws/deploy/observability/check-runbook.mjs
```

Jest and Supertest cover server units, API boundaries, database integration, and shipping flows. Vitest and React Testing Library cover components. Playwright covers browser login, order creation, label generation, filters, carrier cards and request counts, and live updates. Node's test runner covers the carrier simulator and deployment checks. Run `npm run test:api`, `npm run test:e2e`, or `npm run test:tracking-integration` from the repository root for the narrower server suites.

For the full backend suite, set `TEST_DATABASE_URL`, `TEST_MONGODB_URI`, and `TEST_REDIS_URL` to disposable instances. Some suites skip when their dependencies are missing. The MongoDB test suite drops its selected test database. Run `DATABASE_URL="$TEST_DATABASE_URL" npm run validate:migrations` to exercise the PostgreSQL schema on the test database. [CI configuration](.github/workflows/ci.yml)
