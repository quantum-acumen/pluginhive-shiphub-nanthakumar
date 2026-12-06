# ShipHub Shipping Management

ShipHub is a React/Vite seller portal backed by a versioned Node.js API. Orders and user accounts are stored in MongoDB; seller and carrier reference data is stored in PostgreSQL. Seller accounts own their orders and use bearer tokens for API access. A mock carrier runs alongside the API in Docker Compose for rate quotes, labels, and signed tracking webhooks.

## Requirements

- Node.js 20.19 or newer
- npm
- Docker and Docker Compose for the complete database-backed setup

## Run the complete stack with Docker Compose

```sh
cp .env.example .env
# Set JWT_SECRET, CARRIER_MOCK_API_KEY, and CARRIER_WEBHOOK_SECRET in .env.
# Generate each value with: node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
docker compose up --build
```

Open `http://localhost:4000`. Compose starts the API, mock carrier, MongoDB, and PostgreSQL on a private network. Only the API and mock-carrier ports are published; database files use named volumes and remain after containers restart or are recreated. Set `USER_ADMIN_API_KEY` in `.env` if you need the separate administrative user, seller-reference, or carrier-reference APIs; seller registration and order fulfilment do not require it.

```sh
docker compose logs -f api
docker compose down
```

`docker compose down` keeps the database volumes. To delete the stored development data too, run `docker compose down -v`. The default PostgreSQL password is for local development only; set `POSTGRES_PASSWORD` in `.env` before using this setup outside a local machine.

## Run the API and frontend locally

Install dependencies and configure the local database URLs:

```sh
npm ci
npm ci --prefix client
cp .env.example .env
cp client/.env.example client/.env
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d mongo postgres
npm run dev
```

The API listens on `http://localhost:4000`; Vite runs on `http://localhost:5173` and proxies `/api/v1` to the API. `MONGODB_URI`, `DATABASE_URL`, `PORT`, `HOST`, `CLIENT_ORIGIN`, `JWT_SECRET`, `CARRIER_API_URL`, `CARRIER_MOCK_API_KEY`, and `CARRIER_WEBHOOK_SECRET` are read from the root `.env`. Configure `USER_ADMIN_API_KEY` to enable protected user and reference-data administration operations. PostgreSQL tables are created idempotently at API startup.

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

The client provides seller registration and sign-in, an order list scoped to the signed-in seller, order creation, carrier-rate comparison, label generation, and tracking history. Order creation validates required fields and shipment dates, displays field-level and server errors, prevents repeated submissions, and shows loading, retry, and empty states. Seller and carrier reference data is an administrative API and is not exposed as seller-management UI.

Then update the password in `DATABASE_URL` in `.env` to the same value and restart the API.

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
| `POST` | `/api/v1/orders` | Create an order |
| `GET` | `/api/v1/orders/:id` | Get one order |
| `PATCH` | `/api/v1/orders/:id/status` | Apply a valid order-status transition (`Pending`, `In Transit`, `Delivered`, `Cancelled`) |

Every order route requires `Authorization: Bearer <seller-jwt>` and returns only orders owned by that seller. Register or sign in using the authentication endpoints below. `page` defaults to `1`; `pageSize` defaults to `10` and is limited to `100`. The list response includes order records and page totals:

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
| `POST` | `/api/v1/auth/register` | Create a seller and linked login account |
| `POST` | `/api/v1/auth/login` | Exchange seller credentials for a JWT |
| `GET` | `/api/v1/auth/me` | Return the authenticated seller account |
| `POST` | `/api/v1/orders/:id/rates` | Compare carrier rates for package dimensions |
| `POST` | `/api/v1/orders/:id/rate` | Select a currently available rate |
| `GET` | `/api/v1/orders/:id/shipment` | Retrieve label and tracking details |
| `POST` | `/api/v1/orders/:id/shipments/labels` | Generate a label for the selected rate |
| `POST` | `/api/v1/webhooks/carriers/:carrierCode` | Receive an HMAC-signed carrier tracking event |

Registration accepts `name`, `email`, `password` (8–128 characters), and optional `address`; it creates both a PostgreSQL seller and a linked MongoDB seller user. Login returns `{ "user": ..., "token": ... }`. The UI stores the JWT in session storage and sends it as a bearer token. Orders created by accounts before seller ownership was introduced are not automatically assigned to any seller; they remain inaccessible through seller-scoped APIs until an administrator safely reconciles ownership.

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

Manual end-to-end seller and carrier check:

```sh
export API=http://localhost:4000
export CARRIER=http://localhost:4010
export CARRIER_MOCK_API_KEY='the-value-from-.env'

# Register and keep the returned token for subsequent calls.
curl -sS "$API/api/v1/auth/register" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Test Seller","email":"seller@example.com","password":"replace-with-a-test-password"}'

# Sign in after registration; copy the token into SELLER_TOKEN.
curl -sS "$API/api/v1/auth/login" \
  -H 'Content-Type: application/json' \
  -d '{"email":"seller@example.com","password":"replace-with-a-test-password"}'
export SELLER_TOKEN='paste-the-returned-token-here'

# Create an order. Copy its id into ORDER_ID.
curl -sS "$API/api/v1/orders" \
  -H "Authorization: Bearer $SELLER_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: manual-shipping-check-001' \
  -d '{"customerName":"Acme Goods","origin":"Austin, TX","destination":"Dallas, TX","shipmentDate":"2026-12-10","estimatedDelivery":"2026-12-12","packageCount":1,"weightKg":2}'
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
  -d "{\"rateId\":\"$RATE_ID\",\"dimensions\":{\"lengthCm\":30,\"widthCm\":20,\"heightCm\":10}}'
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

The schema provides seller-authenticated `orders(page, pageSize, customerName)` and `order(id)` queries and order mutations. Seller-reference queries (`sellers`, `seller(id)`) and user operations require the separate `USER_ADMIN_API_KEY` bearer token. `createOrder(input, idempotencyKey)` and `updateOrderStatus(id, status)` mutations reuse the REST order validation and business logic. Include `Authorization: Bearer <seller-jwt>` for order operations.

```graphql
mutation CreateOrder($input: CreateOrderInput!) {
  createOrder(input: $input, idempotencyKey: "seller-app-order-001") {
    id
    orderNumber
    status
  }
}
```

For a quick seller query:

```sh
curl -sS http://localhost:4000/graphql \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $USER_ADMIN_API_KEY" \
  -d '{"query":"{ sellers { id name email carrierName } }"}'
```

Provide the order input fields `customerName`, `origin`, `destination`, `shipmentDate`, `estimatedDelivery`, `packageCount`, and `weightKg`. Dates use `YYYY-MM-DD`. GraphQL errors include a safe message and a machine-readable `extensions.code`; invalid IDs, validation failures, and missing records use the same service-level errors as REST. The endpoint accepts GraphQL operations over JSON POST requests.

User, seller-reference, and carrier-reference administration is protected separately with an `Authorization: Bearer <USER_ADMIN_API_KEY>` header. Generate a long random key, put it in `.env`, and recreate the API container after changing it; Compose passes it to the API. User queries and mutations return `UNAUTHORIZED` when the key is missing or incorrect, and `USER_ADMIN_AUTH_NOT_CONFIGURED` if the server has no key configured. User management is disabled until configured. The API only accepts `name`, `email`, and `password` for user writes, assigns the default `user` role, hashes passwords with scrypt, and omits password hashes from both APIs. This administrator key is separate from seller JWTs.

Manual user-flow check (after setting `USER_ADMIN_API_KEY` and starting the stack):

```sh
export USER_ADMIN_API_KEY='your-local-admin-key'

# Create a user using GraphQL.
curl -sS http://localhost:4000/graphql \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $USER_ADMIN_API_KEY" \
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
  -H "Authorization: Bearer $USER_ADMIN_API_KEY"

# Query users via GraphQL; no password field exists in the schema.
curl -sS http://localhost:4000/graphql \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $USER_ADMIN_API_KEY" \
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

Every user, seller-reference, and carrier-reference endpoint requires `Authorization: Bearer <USER_ADMIN_API_KEY>`. Creation requires `name`, `email`, and a password of 8–128 characters; updates accept any non-empty subset of those fields. Passwords are stored as scrypt hashes and are never returned. User role/status fields cannot be changed through these APIs. Invalid IDs/input return `400`, missing users return `404`, and duplicate emails return `409`.

### Sellers and carriers (PostgreSQL)

| Method | Path | Description |
| --- | --- | --- |
| `GET` / `POST` | `/api/v1/sellers` | List / create sellers |
| `GET` / `PATCH` / `DELETE` | `/api/v1/sellers/:id` | Retrieve / update / remove a seller |
| `GET` / `POST` | `/api/v1/carriers` | List / create carriers |
| `GET` / `PATCH` / `DELETE` | `/api/v1/carriers/:id` | Retrieve / update / remove a carrier |

Seller creation requires `name` and `email`; `address` and a nullable `carrierId` are optional. Carrier creation requires `name`; `contactEmail` and `phone` are optional. Emails and carrier names are unique. A seller can reference a preferred carrier; deleting a carrier clears that reference. Seller reads join carrier names, and carrier lists group sellers to return a `sellerCount`.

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

The image includes the production API dependencies and built frontend, but no database or `.env` file. Configure `MONGODB_URI` and `DATABASE_URL` to reachable database hosts when running it independently.

## Frontend structure and configuration

The React/Vite app starts in `client/src/main.tsx`; `App.tsx` handles seller session state, order listing, and order details. REST request functions live in `client/src/api/`; seller sign-in and fulfilment UI components live in `client/src/components/`; shared order types are in `client/src/types/order.ts`, and styles are in `client/src/App.css` and `client/src/index.css`.

Run the frontend on its own with `npm ci --prefix client` and `npm run dev --prefix client`. It uses the Vite `/api/v1` proxy by default. To point it at another API origin, set the optional `VITE_API_BASE_URL` in `client/.env` (for example `http://localhost:4000`); the API's `CLIENT_ORIGIN` must allow the frontend origin for cross-origin requests. Seller accounts register or sign in through the UI; administrative reference-data routes require `USER_ADMIN_API_KEY` and are intentionally not part of the seller portal.

## Quality checks and tests

```sh
npm test
npm run lint
npm run build
```

Jest tests cover order API responses, customer search, status updates, validation, pagination, invalid/missing IDs, idempotency/replay conflicts, PostgreSQL resource operations, and unexpected error handling. The tests use fake repositories and do not require running databases. Docker Compose can be used to smoke-test the live database connections and API:

```sh
curl http://localhost:4000/health
curl 'http://localhost:4000/api/v1/orders?page=1&pageSize=10' \
  -H 'Authorization: Bearer SELLER_JWT'
docker compose restart api
curl 'http://localhost:4000/api/v1/orders?page=1&pageSize=10' \
  -H 'Authorization: Bearer SELLER_JWT'
```
