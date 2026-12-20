# ShipHub configuration and operations

## Configuration by environment

The application reads configuration at runtime. Keep environment values out of application code and images:

- **Development:** create `.env` from `.env.example` if it does not already exist, generate local secrets, and run `npm run dev`. The API reads `.env`; Vite reads `client/.env`. Start the mock carrier separately when testing rates, labels, or tracking; see the local run instructions in the README.
- **Tests:** run `NODE_ENV=test LOG_LEVEL=error npm test`. Unit, API, and carrier-backed E2E tests use isolated test doubles; database integration tests additionally require dedicated test database URLs.
- **Production-like Compose:** the API and carrier containers run with `NODE_ENV=production` and `COMPOSE_LOG_LEVEL` (default `info`). Compose uses service DNS names for database and carrier communication. The same images can use different runtime environment values.

The Compose setup requires `JWT_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `USER_ADMIN_API_KEY`, `CARRIER_MOCK_API_KEY`, and `CARRIER_WEBHOOK_SECRET`. The Admin email and password bootstrap the first Admin account and are also used by the shared web login. Generate the secret values independently with:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Put local values in `.env`, which is ignored by Git and excluded from Docker build contexts. Restrict its permissions with `chmod 600 .env`. Do not paste secret values into issue reports, command logs, screenshots, or browser/client configuration. The example file intentionally contains empty secret fields.

The web app uses a role-specific JWT for Admin and Seller access. The legacy `USER_ADMIN_API_KEY` remains supported for administrative API clients. `ADMIN_EMAIL` and `ADMIN_PASSWORD` are required for production startup and should be provided through a secret manager in production. `VITE_API_BASE_URL` is a public API origin only and must never contain a token or secret. For same-origin production deployments, leave it empty.

### Environment variables

| Variable | Purpose | Notes |
| --- | --- | --- |
| `NODE_ENV` | Runtime environment | `development`, `test`, or `production` |
| `LOG_LEVEL` | Local/API log verbosity | `debug`, `info`, `warn`, `error`, `silent` |
| `COMPOSE_LOG_LEVEL` | Container log verbosity | Defaults to `info` |
| `REDIS_URL` | Redis rate-cache connection | Optional for host development; Compose points to its private Redis service |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OpenTelemetry collector base URL | Optional; Compose points to Jaeger OTLP HTTP on port 4318 |
| `HOST`, `PORT` | API bind address and port | Compose binds to `0.0.0.0` |
| `CLIENT_ORIGIN` | Allowed browser origin | Required in production |
| `MONGODB_URI`, `DATABASE_URL` | Database connection strings | Host-run development uses loopback ports; Compose overrides them with service names |
| `POSTGRES_PASSWORD` | PostgreSQL initial role password | A local example only; use URL-safe hex, and keep it synchronized with the URL and initialized volume |
| `JWT_SECRET` | Admin and Seller JWT signing key | At least 32 bytes |
| `ADMIN_EMAIL` | Initial Admin login email | Valid email; required in production |
| `ADMIN_PASSWORD` | Initial Admin login password | At least 12 bytes; required in production |
| `ADMIN_NAME` | Initial Admin display name | Defaults to `ShipHub Admin` |
| `USER_ADMIN_API_KEY` | Legacy administrative bearer key | At least 32 bytes; required by Compose |
| `CARRIER_API_URL` | API-to-carrier URL | Local: `http://localhost:4010`; Compose: carrier service DNS |
| `CARRIER_MOCK_API_KEY` | API-to-mock-carrier credential | At least 32 bytes |
| `CARRIER_WEBHOOK_SECRET` | HMAC webhook signing secret | At least 32 bytes; shared only by API and mock carrier |
| `CARRIER_FAULTS_ENABLED` | Enable carrier failure simulation | Mock carrier only; defaults to `false`; set to `true` only for controlled testing |
| `CARRIER_FAULT_ADMIN_KEY` | Manage simulated carrier failures | Mock carrier only; required when fault simulation is enabled; at least 32 bytes and different from `CARRIER_MOCK_API_KEY` |
| `SHIPHUB_WEBHOOK_URL` | Mock-to-API webhook URL | Local uses `localhost`; Compose uses the `api` service name |
| `CARRIER_TIMEOUT_MS` | Outbound carrier timeout | Defaults to 3000 ms |
| `CARRIER_MAX_REQUEST_BYTES` | Mock carrier request limit | Defaults to 16384; range 1024–1048576 |
| `MONGO_SERVER_SELECTION_TIMEOUT_MS` | Mongo connection timeout | Defaults to 5000 ms |
| `POSTGRES_CONNECTION_TIMEOUT_MS` | PostgreSQL connection timeout | Defaults to 5000 ms |
| `POSTGRES_POOL_MAX` | Maximum PostgreSQL pool size | Defaults to 10 |
| `DATABASE_CONNECT_ATTEMPTS` | Startup retry count | Defaults to 12 |
| `DATABASE_RETRY_DELAY_MS` | Startup retry delay | Defaults to 1500 ms |
| `API_PORT`, `CARRIER_MOCK_PORT` | Host-published ports | Defaults to 4000 and 4010 |
| `API_CONTAINER_PORT`, `CARRIER_CONTAINER_PORT` | Container listener ports | Defaults to 4000 and 4010 |
| `MONGO_LOCAL_PORT`, `POSTGRES_LOCAL_PORT` | Local-only database ports | Defaults to 27018 and 5433 |
| `API_PROXY_TARGET` | Vite development proxy destination | Optional override in `client/.env`; otherwise uses root `PORT` or 4000 |
| `VITE_API_BASE_URL` | Browser-visible API origin | Set in `client/.env` only when relative same-origin requests are unsuitable |

The server accepts Docker-secret file mounts through `JWT_SECRET_FILE`, `USER_ADMIN_API_KEY_FILE`, `CARRIER_MOCK_API_KEY_FILE`, and `CARRIER_WEBHOOK_SECRET_FILE`. When set, the file value takes precedence over the corresponding environment variable. Mount secret files read-only using the deployment platform’s secret mechanism; do not copy them into the image or commit them. Compose environment values are convenient for local development but are visible to users with access to container metadata; use mounted secrets or an external secret manager in production.

### Test and schema checks

Use `npm test` for Jest unit, API, and shipping E2E tests; `npm run test:carrier` runs the mock carrier's Node test suite. `npm run lint` and `npm run build` provide static and frontend build checks. The shipping E2E starts a separate carrier process with in-memory order/shipment repositories. Database integration tests only run when both `TEST_MONGODB_URI` and `TEST_DATABASE_URL` point to dedicated test databases. The MongoDB database is dropped by the test suite, so never use a development or production URL.

The PostgreSQL schema is an idempotent baseline applied at API startup. Validate forward setup, transactional rollback, and repeat application with `npm run validate:migrations` against an isolated database in `DATABASE_URL`. The validator expects an empty schema, verifies that rollback removes the created tables, then applies the schema twice and checks the carrier UUID relationship. GitHub Actions runs it against a disposable PostgreSQL service. Before introducing data-destructive migrations, provide a tested down migration and a database backup/restore plan; do not treat this baseline validator as a production rollback tool.

CI stages are dependency installation, server lint, frontend build, PostgreSQL schema validation, Jest (including MongoDB/PostgreSQL integration tests and the carrier-backed E2E flow), then mock-carrier tests. A failed command fails the job. CI services and credentials are disposable test-only values; no deployment occurs.

Configuration is validated before the API starts. Missing secrets, invalid ports, unsupported log levels, or malformed URLs produce an error naming the setting, never its value. Logs redact configured credentials and bearer tokens. Check whether a variable is set without printing it:

```sh
docker compose exec -T api node -e "for (const name of ['JWT_SECRET','USER_ADMIN_API_KEY','CARRIER_MOCK_API_KEY','CARRIER_WEBHOOK_SECRET']) console.log(name + ': ' + (process.env[name] ? 'set' : 'missing'))"
```

## Start and verify the Compose environment

```sh
test -f .env || cp .env.example .env
# Add independently generated secrets to .env before startup.
bash infra/local/create-postgres-tls.sh
docker compose config --quiet
docker compose up --build -d
docker compose ps
curl -fsS http://localhost:4000/health
curl -fsS http://localhost:4010/health
curl -fsS http://localhost:4000/health/ready
curl -fsS http://localhost:4000/metrics
curl -fsS http://localhost:4008/metrics
```

Compose uses `NODE_ENV=production` for the API and worker. Both PostgreSQL URLs use `sslmode=verify-full` with the generated local CA. Each certificate names its Compose service via a DNS subject alternative name. The health checks connect by that name and execute `SELECT 1` over verified TLS. To rotate expired local certificates, move `secrets/compose-postgres-tls` aside, rerun the generator, then recreate the two databases, API and worker with their existing named volumes. [PostgreSQL certificate verification](https://www.postgresql.org/docs/current/libpq-ssl.html)

The normal Compose network keeps MongoDB and PostgreSQL private. The local override publishes them on loopback only. Confirm API-to-carrier DNS and health from inside the API container without printing secrets:

```sh
docker compose exec -T api node -e "fetch(process.env.CARRIER_API_URL + '/health').then(async (r) => { console.log('carrier health:', r.status); process.exitCode = r.ok ? 0 : 1 }).catch((e) => { console.error('carrier connection failed:', e.cause?.code || e.name); process.exitCode = 1 })"
docker compose exec postgres pg_isready -U shiphub -d shiphub
docker compose exec mongo mongosh --quiet --eval "db.adminCommand('ping').ok"
```

Verify persistence safely by signing in as Admin, creating a seller account, assigning a test order to that seller, and then confirming that the seller can retrieve that order while another seller cannot. Restart only the API and repeat the check. `docker compose restart api` does not delete database data. Avoid `docker compose down -v` unless you deliberately intend to delete the database volumes.

## Linux and container troubleshooting

Use the host shell to identify the working directory, files, users, permissions, processes, and listening ports:

```sh
pwd
ls -lah
whoami
id
stat -c '%a %U:%G %n' .env
ps -ef | grep '[n]ode'
ss -lntp
```

Inspect service state and recent logs:

```sh
docker compose ps
docker compose logs --tail=100 api
docker compose logs --tail=100 carrier-mock
docker compose logs --tail=100 mongo postgres
docker compose exec api sh -c 'id; ps'
```

Do not dump container environments with `env` or `printenv`; that prints credentials. Use the presence-only check above. Containers run as the unprivileged `node` user. Do not solve permission problems with `chmod 777`; check ownership and grant only the needed access.

| Symptom | Diagnosis | Fix |
| --- | --- | --- |
| API exits before listening | Check `docker compose logs --tail=100 api`; startup validation reports the missing setting name | Set the required value in the runtime environment and recreate the API container |
| `ECONNREFUSED` for Mongo/PostgreSQL | `localhost` inside a container means that same container | Use Compose service names and internal ports: `mongo:27017`, `postgres:5432` |
| PostgreSQL reports password authentication failure after changing `.env` | The initialized PostgreSQL volume retains its original role password | Restore the matching `POSTGRES_PASSWORD`/`DATABASE_URL`, or deliberately alter the role in the database; do not delete the volume as a shortcut |
| Carrier rates return unavailable | Check carrier health and API-to-carrier DNS from the API container | Use `http://carrier-mock:<container-port>` in Compose; reserve `localhost:<published-port>` for host-run development |
| Carrier webhook never updates tracking | Inspect carrier logs for retry results and verify API health | Confirm `SHIPHUB_WEBHOOK_URL` points to the API service, both services use the same webhook secret, and the URL ends at `/api/v1/webhooks/carriers` |
| Browser cannot reach the API | Check the browser origin, `CLIENT_ORIGIN`, Vite proxy target, and host-published API port | Keep local origin and `CLIENT_ORIGIN` consistent; set `API_PROXY_TARGET` in `client/.env` |
| Container is healthy but requests fail | Health checks only confirm the health endpoint, not every dependency or feature | Check API logs, inspect dependencies individually, and call carrier health from the API container |
| API listens but host cannot connect | Check the configured bind address and port mapping | Bind to `0.0.0.0` in the container and publish the intended host port |
| Permission denied reading `.env` or a mounted secret | Check `stat`, container user, and read-only mount permissions | Restrict local `.env` to the owner; grant the container read access only to the mounted secret files it needs |

Use `getent hosts mongo postgres carrier-mock` inside a container if available; otherwise use the Node `fetch` health probe. A service name resolves only on the shared Compose network. Recreate containers after changing Compose environment values so the new values are applied (for example, `docker compose up -d --force-recreate api carrier-mock`). Do not print secret values while diagnosing.
