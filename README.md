# ShipHub Shipping Management

ShipHub is the existing React/Vite shipping app with a versioned Node.js API. Orders are stored in MongoDB; seller and carrier reference data is stored in PostgreSQL.

## Requirements

- Node.js 20.19 or newer
- npm
- Docker and Docker Compose for the complete database-backed setup

## Run the complete stack with Docker Compose

```sh
cp .env.example .env
docker compose up --build
```

Open `http://localhost:4000`. Compose starts the API, MongoDB and PostgreSQL on a private network. Only the API port is published. Database files use named volumes and remain after containers restart or are recreated.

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

The API listens on `http://localhost:4000`; Vite runs on `http://localhost:5173` and proxies `/api/v1` to the API. `MONGODB_URI`, `DATABASE_URL`, `PORT`, `HOST`, and `CLIENT_ORIGIN` are read from the root `.env`. PostgreSQL tables are created idempotently at API startup.

The local override publishes MongoDB and PostgreSQL only on loopback (`27018` and `5433`) so the host-run API can reach them. The normal `docker compose up --build` setup does not publish database ports. Keep the password in `DATABASE_URL` synchronized with `POSTGRES_PASSWORD`. PostgreSQL only applies `POSTGRES_PASSWORD` when its data volume is initialized; changing it later does not change the stored role password. To apply a new password to an existing local Compose database, run:

```sh
docker compose exec postgres psql -U shiphub -d shiphub \
  -c "ALTER ROLE shiphub WITH PASSWORD 'your-local-password';"
```

The client has Orders, Sellers, and Carriers sections. Sellers and carriers can be added, edited, and removed from the client; seller records can also reference a preferred carrier. This is an administrative interface, not separate seller workspaces: orders are currently shared and are not assigned to a seller.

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
| `PATCH` | `/api/v1/orders/:id/status` | Update status to `Pending`, `In Transit`, or `Delivered` |

`page` defaults to `1`; `pageSize` defaults to `10` and is limited to `100`. The list response includes order records and page totals:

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
  -H 'Content-Type: application/json' \
  -d '{"status":"In Transit"}'
```

Only the three listed statuses are accepted; invalid order IDs or status values return `400`, and an order that does not exist returns `404`.

Create an order with an idempotency key. Repeating the same request with the same key returns the original order (`200` rather than `201`); reusing the key with different order details returns `409`.

```sh
curl -X POST http://localhost:4000/api/v1/orders \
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

## Quality checks and tests

```sh
npm test
npm run lint
npm run build
```

Jest tests cover order API responses, customer search, status updates, validation, pagination, invalid/missing IDs, idempotency/replay conflicts, PostgreSQL resource operations, and unexpected error handling. The tests use fake repositories and do not require running databases. Docker Compose can be used to smoke-test the live database connections and API:

```sh
curl http://localhost:4000/health
curl 'http://localhost:4000/api/v1/orders?page=1&pageSize=10'
docker compose restart api
curl 'http://localhost:4000/api/v1/orders?page=1&pageSize=10'
```
