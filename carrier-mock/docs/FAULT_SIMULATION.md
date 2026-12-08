# Fault simulation

The mock carrier API can be told to misbehave on purpose, so you can test how
the calling application copes with carrier outages, slowness and bad responses.

It is **off by default**. Nothing described here exists unless you opt in.

## Turning it on

| Variable | Required | Meaning |
| --- | --- | --- |
| `CARRIER_FAULTS_ENABLED` | no | `true` to enable. Anything other than `true`/`false` stops the server starting. Default `false`. |
| `CARRIER_FAULT_ADMIN_KEY` | when enabled | Secret (32+ bytes, or `CARRIER_FAULT_ADMIN_KEY_FILE`) used to manage fault rules. Must differ from `CARRIER_MOCK_API_KEY`. |

The server logs a warning at start-up when faults are enabled. Do not enable it
in a shared or production environment.

## Managing rules

All admin calls send the header `X-Admin-Key: <CARRIER_FAULT_ADMIN_KEY>`.
The normal `X-API-Key` does **not** work here, and the admin key does not work
on `/rates`, `/labels` or `/events`.

| Call | Result |
| --- | --- |
| `GET /admin/faults` | `200 { rules, limits }` |
| `POST /admin/faults` | `201` with the created rule (JSON body, see below) |
| `DELETE /admin/faults/{id}` | `200 { deleted: true }` or `404` |
| `DELETE /admin/faults` | `200 { cleared: <count> }` |

If faults are not enabled these paths behave like any unknown path (`404`).

### Rule fields

| Field | Default | Notes |
| --- | --- | --- |
| `mode` | required | See modes below. |
| `endpoint` | `*` | `*`, `rates`, `labels` or `events`. `/health` is never affected. |
| `carrierCode` | none | `swiftship`, `parcelpost` or `greenfreight`. Without it the rule hits the whole endpoint; with it, only that carrier (see below). |
| `probability` | `1` | Greater than 0, at most 1. `0.3` fails roughly 3 in 10 matching requests. |
| `times` | unlimited | Stop after this many triggers (1 to 10000). Good for "fail twice, then recover" retry tests. |
| `ttlSeconds` | `3600` | Rule deletes itself after this long (1 to 86400). |
| `status` | `500` | `error` mode only: `500`, `502` or `504`. |
| `delayMs` | `1000` / `30000` | `slow`: 1 to 30000. `timeout`: how long to hold the connection, 1 to 60000. |
| `retryAfterSeconds` | `30` | `unavailable` / `rate_limited` only: value of the `Retry-After` header, 1 to 3600. |

Unknown fields, or fields that don't belong to the chosen mode, are rejected
with `400 INVALID_FAULT_RULE` and a `details` list. At most 20 rules can be
active at once (`409 FAULT_LIMIT_REACHED`).

### Modes

| Mode | What the client sees |
| --- | --- |
| `error` | `500`, `502` or `504` with `SIMULATED_CARRIER_ERROR`. |
| `unavailable` | `503 CARRIER_UNAVAILABLE` plus `Retry-After`. |
| `rate_limited` | `429 RATE_LIMITED` plus `Retry-After`. |
| `timeout` | No response. The connection is held for `delayMs`, then dropped. Set the caller's own timeout lower than `delayMs` to see a client timeout. |
| `slow` | The correct answer, but only after `delayMs`. |
| `connection_reset` | The connection is dropped immediately with no response. |
| `malformed_response` | `200` with a truncated JSON body, to test parsing errors. |

Every simulated response carries `X-Fault-Simulated: <rule id>` so logs and
tests can tell a simulated failure from a real bug. (Not `timeout`,
`slow` or `connection_reset`, which send no simulated response.)

### Whole-endpoint versus single-carrier faults

* **No `carrierCode`**: applies before the request is processed, so even an
  invalid request gets the simulated failure.
* **With `carrierCode`**:
  * `/rates` models a **partial outage**: the response is still `200`, that
    carrier's quote is left out, and a new field lists it:
    `"unavailableCarriers": [{ "carrierCode": "swiftship", "reason": "timeout" }]`.
    A `slow` rule delays the whole response instead. If every carrier is
    faulted, `rates` is an empty list.
  * `/labels` fails once the selected rate's carrier is known (invalid requests
    still get their normal `400`/`409` first).
  * `/events` fails after the event itself has been validated; no webhook is sent.

## Examples

```bash
ADMIN='X-Admin-Key: <admin key>'
BASE=http://localhost:4010

# SwiftShip is down for the next 10 minutes
curl -X POST $BASE/admin/faults -H "$ADMIN" -H 'Content-Type: application/json' \
  -d '{"mode":"unavailable","carrierCode":"swiftship","endpoint":"rates","ttlSeconds":600}'

# The label service fails twice, then works (retry test)
curl -X POST $BASE/admin/faults -H "$ADMIN" -H 'Content-Type: application/json' \
  -d '{"mode":"unavailable","endpoint":"labels","times":2,"retryAfterSeconds":1}'

# 30% of everything times out after holding the connection for 15 s
curl -X POST $BASE/admin/faults -H "$ADMIN" -H 'Content-Type: application/json' \
  -d '{"mode":"timeout","delayMs":15000,"probability":0.3}'

# Look at, then remove, everything
curl $BASE/admin/faults -H "$ADMIN"
curl -X DELETE $BASE/admin/faults -H "$ADMIN"
```

## Built-in safety limits

* Off unless `CARRIER_FAULTS_ENABLED=true`; separate admin key required.
* Rules are held in memory only: a restart clears them.
* Every rule expires (default 1 hour, maximum 24 hours).
* Maximum 20 rules; delays and hold times are capped.
* At most 100 `timeout` connections are held at once; beyond that the mock
  answers `503` immediately instead of holding more sockets.
* A held connection is released as soon as the client disconnects.

## Running the tests

```bash
npm test      # Node 22+, no dependencies to install
```
