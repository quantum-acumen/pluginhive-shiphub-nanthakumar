# Security review: mock carrier API and fault simulation

| | |
| --- | --- |
| Date | 2026-12-07 |
| Scope | Every file in this folder: `server.js`, `faults.js` (new), `config.js`, `logger.js`, `rates.js`, `webhooks.js`, `Dockerfile`, `.dockerignore`, `package.json` |
| Endpoints | `GET /health`, `POST /rates`, `POST /labels`, `POST /events`, and the new `/admin/faults` family |
| Method | Manual code review, then each suspected problem was reproduced against the original code before being fixed, and re-tested afterwards |
| Reviewer | AI-assisted review. It has not had a human security sign-off; treat it as a strong first pass, not a certification |
| Runtime | Node v22.23.5 |

## 1. Summary

* The new failure-simulation feature adds a new way to disrupt the service, so
  it was designed to be **off by default, behind a separate admin key, strictly
  validated and self-expiring** (section 3).
* The review also found **one high-severity bug in the existing code**: a
  single unauthenticated request can crash the whole process (F-01). It is
  fixed.
* 7 issues were found in the existing code and fixed (F-01 to F-07). 6 further
  issues are **not fixed** and are listed with recommendations (section 5).
* 37 automated tests pass (section 6), repeated 5 times with no failures.
* The Docker image could **not** be built in the review environment (no Docker
  daemon). Only a static check that every imported file is copied was done.

## 2. Findings in the existing code

Severity is judged for a mock service that is normally run in a private
network. If it is reachable from the internet, treat Medium as High.

| ID | Severity | Where | Problem and risk | Fix implemented | Status |
| --- | --- | --- | --- | --- | --- |
| F-01 | **High** | `server.js`, request handler, every endpoint including `/health` | `new URL(request.url, "http://" + Host)` throws on a malformed request target (`GET //[`) or Host header (`Host: [`). The handler is `async`, so the throw becomes an unhandled rejection and **Node exits**. No credentials needed. One packet takes the mock down. Reproduced: process exited with code 1 for both inputs. | URL parsed against a fixed base, inside `try/catch`; invalid targets get `400 INVALID_REQUEST`. The Host header is no longer used. | Fixed, tested |
| F-02 | Medium | `server.js` `parseJson`, `POST /rates`, `/labels`, `/events` | A body over the limit made the server call `request.destroy()`, killing the socket. The client got a connection reset instead of the intended `413`, so it cannot tell "too large" from "server down" and may retry the same oversize body. Reproduced: `ECONNRESET` on a 200 KB body. | `Content-Length` checked up front; for chunked bodies reading stops without destroying the socket; the `413` is sent with `Connection: close`. | Fixed, tested (declared and chunked) |
| F-03 | Low | `server.js`, body parsing before routing | A JSON body was required for *every* method and path, so `GET /anything` returned `400 invalid JSON` instead of `404`. It hides real routing errors and would have made the new admin paths look different when the feature is off. | Body is parsed only for `POST` routes. | Fixed, tested |
| F-04 | Low | `server.js`, HTTP server settings | No explicit limits on how long a client may take to send headers or a body. Node's defaults (60 s headers, 300 s request) let a few slow connections tie up the mock. | `headersTimeout` 10 s, `requestTimeout` 30 s. These apply to *receiving* the request only, so simulated slow responses are not affected. | Fixed. **Not covered by an automated test** |
| F-05 | Low | `server.js`, `POST /events`, field `occurredAt` | Any JSON value (object, number, 16 KB string) was copied into the signed webhook payload. Receivers that trust a signed payload would receive attacker-shaped data. | Must be a string of at most 64 characters that parses as a date; it is re-emitted as an ISO timestamp. Invalid values get `400 INVALID_EVENT`. | Fixed, tested |
| F-06 | Low | `server.js` `send` | Responses had no `Cache-Control: no-store` or `X-Content-Type-Options: nosniff`. Rate quotes and tracking numbers could be cached by an intermediary. | Both headers on every JSON response. | Fixed, tested |
| F-07 | Low | `logger.js` | Key-name redaction matched `API_KEY` but not `apiKey`, and had no pattern for the new admin key, so a logged object field with such a name was printed. (Value-based redaction already caught configured secrets.) | Pattern extended to `API[_-]?KEY` and `ADMIN[_-]?KEY`; the admin key is also registered as a sensitive value. | Fixed, tested |

Reviewed and found acceptable: API key comparison (hashes both sides, then
`timingSafeEqual`); secrets read from `_FILE` and checked for 32+ bytes; the
webhook signature uses HMAC-SHA256 over the exact body sent; the container
runs as the non-root `node` user; `.env` files are excluded from the image;
the service has **no third-party dependencies**, so there is no
supply-chain exposure.

## 3. Risk assessment of the new fault simulation

Fault simulation lets a caller make the service fail. That is the point of the
feature, and also the risk. These are the threats considered and how each is
handled.

| Threat | Affected | Mitigation implemented | Verified by test |
| --- | --- | --- | --- |
| Feature left on in a shared or production environment, so any client can cause outages | all endpoints | Off unless `CARRIER_FAULTS_ENABLED=true`; strict `true`/`false` parsing; warning logged at start-up | disabled-mode tests; config test |
| Normal API clients reconfiguring or removing faults | `/admin/faults*` | Separate `CARRIER_FAULT_ADMIN_KEY`, required when enabled, must differ from the API key; compared in constant time; API key is rejected on admin routes and admin key is rejected on API routes | "requires the admin key, and the API key is not enough" |
| Admin routes discoverable when the feature is off | `/admin/faults*` | Not routed at all when off; they fall through to the normal key check and `404` | "does not expose the admin endpoints" |
| Malicious or accidental rule payloads (prototype keys, huge delays, odd types) | `POST /admin/faults` | Allow-list of fields; every value type- and range-checked; fields that do not belong to the mode are rejected; all problems returned together | rule-validation unit and integration tests |
| Resource exhaustion by many held connections (`timeout` mode) | process memory and sockets | Hold time capped at 60 s; at most 100 simultaneous holds (extra requests get an immediate `503`); a hold is released as soon as the client disconnects | hold-limit unit test |
| Resource exhaustion by many rules | process memory | At most 20 active rules (`409 FAULT_LIMIT_REACHED`) | rule-cap tests (unit and HTTP) |
| A forgotten rule breaking tests for days | all endpoints | Every rule expires (default 1 h, maximum 24 h); rules are memory-only so a restart clears them | TTL unit test |
| Faults hiding the service's health from orchestrators | `/health` | `/health` is answered before any fault logic | "simulates a 503 outage ... then recovers" |
| Secret leakage through logs or responses | logs, `GET /admin/faults` | Admin key redacted by value and by field name; rule listings never contain keys | logger test; "does not leak the admin key" |
| Simulated failures mistaken for real bugs | operators | `X-Fault-Simulated: <rule id>` header; every injected fault is logged at `warn` | header assertions |

Accepted limits of the design (not bugs, but worth knowing): rules are per
process, so several replicas would not share them; one shared admin key means
rule changes cannot be attributed to a person; the admin key travels over plain
HTTP like the rest of the mock (see O-4).

## 4. Affected files

| File | Change |
| --- | --- |
| `faults.js` | **New.** Rule validation, matching, expiry, and the behaviour for each failure mode |
| `server.js` | Admin routes; fault injection points on `/rates`, `/labels`, `/events`; fixes F-01 to F-06 |
| `config.js` | `CARRIER_FAULTS_ENABLED`, `CARRIER_FAULT_ADMIN_KEY` |
| `logger.js` | Wider redaction pattern (F-07) |
| `Dockerfile` | Copies `faults.js` (the image would not start without it) |
| `.dockerignore` | Keeps `test/`, `docs/` and markdown out of the image |
| `package.json` | `npm test` script and `engines` (Node 22+) |
| `test/` | **New.** 37 tests |
| `docs/FAULT_SIMULATION.md` | **New.** How to use the feature |

## 5. Open issues and recommended improvements (not fixed)

| ID | Severity | Where | Issue | Recommendation |
| --- | --- | --- | --- | --- |
| O-1 | Medium | `server.js` `hasApiKey`, admin check | No limit on failed key attempts, so keys can be guessed at network speed. The 32-byte minimum makes this impractical, but it is also unlimited noise. | Put the mock behind a proxy with rate limiting, or add a small in-process per-IP failure counter returning `429`. |
| O-2 | Medium | `server.js` `/events`, `webhooks.js` | Each accepted event starts a background delivery that can run up to 5 attempts (3 s timeout each, plus back-off), roughly 18 s. A client with the API key can start thousands at once and exhaust memory and sockets. | Use a queue with a concurrency cap (for example 10) and reject with `503` when full. |
| O-3 | Low | `webhooks.js` | The signature covers the body only, so a captured webhook can be replayed later. | Sign `timestamp + "." + body`, send `X-Carrier-Timestamp`, and have the receiver reject anything older than a few minutes. The `eventId` already allows de-duplication. |
| O-4 | Low | `config.js` `HOST` default, `Dockerfile` | Listens on `0.0.0.0` over plain HTTP. If the port is published, API and admin keys cross the network in clear. | Do not publish port 4010 to the host or internet; keep it on the internal Docker network. When faults are enabled, bind to loopback or an internal network only. |
| O-5 | Low | `webhooks.js` `fetch` | Redirects are followed by default, so a misconfigured webhook endpoint could bounce the signed body to another host. The URL is operator-configured, not request-controlled. | Pass `redirect: 'manual'` and treat 3xx as a failure. |
| O-6 | Low | `Dockerfile` | No `HEALTHCHECK`; base image pinned by tag, not digest. | Add a health check against `/health`; pin `node:22-alpine@sha256:...` and refresh regularly. **The image was not built during this review.** |

## 6. Test results

Command: `npm test` (runs `node --test "test/**/*.test.js"`; Node v22.23.5; no packages to install).

**Result: 37 passed, 0 failed.** The suite was run 5 more times back to back
with the same result (no flaky tests observed).

### Before and after, for the problems found

| Check | Original code | Updated code |
| --- | --- | --- |
| `GET //[ HTTP/1.1` | Process exits (code 1) | `400 Bad Request`, server keeps running |
| `Host: [` | Process exits (code 1) | Normal answer, server keeps running |
| 200 KB request body | Connection reset (no status) | `413 REQUEST_TOO_LARGE` |
| `GET /rates` (valid key, no body) | `400 invalid JSON` | `404 NOT_FOUND` |

### Every test

* PASS: applies defaults
* PASS: rejects unknown fields, bad modes and out-of-range values

**normalizeRule**

* PASS: matches by endpoint and carrier scope
* PASS: stops matching after `times` and counts triggers
* PASS: honours probability using the injected random source
* PASS: expires rules after their ttl
* PASS: caps the number of rules
* PASS: removes one rule or all of them
* PASS: does not expose internal timestamps as numbers
* PASS: limits concurrent timeout holds and releases them when the client leaves

**createFaultRegistry**

* PASS: redacts configured secrets, bearer tokens and admin/api key fields

**logger redaction**

* PASS: does not expose the admin endpoints
* PASS: serves rates normally and adds no fault markers

**fault simulation disabled (default)**

* PASS: refuses to start with faults enabled but no admin key
* PASS: refuses an admin key equal to the API key
* PASS: rejects a non-boolean CARRIER_FAULTS_ENABLED

**configuration**

* PASS: requires the admin key, and the API key is not enough
* PASS: validates rules and reports every problem
* PASS: simulates a 503 outage with Retry-After, then recovers when cleared
* PASS: simulates 5xx errors and rate limiting
* PASS: fails only the requested number of times
* PASS: applies probability (0.5 over 60 calls is neither never nor always)
* PASS: models a single-carrier outage on /rates as a partial result
* PASS: fails label creation only for the faulted carrier
* PASS: adds latency with "slow" but still returns the real answer
* PASS: hangs on "timeout" so the client times out, and the server stays healthy
* PASS: drops the connection for "connection_reset"
* PASS: returns a truncated body for "malformed_response"
* PASS: simulates failing event intake without delivering a webhook
* PASS: caps the number of active rules at 20
* PASS: does not leak the admin key into logs or responses

**fault simulation enabled**

* PASS: survives malformed request targets and Host headers instead of crashing
* PASS: delivers a 413 for oversize bodies (declared and undeclared length)
* PASS: answers unknown routes with 404 rather than a JSON-parse 400
* PASS: still rejects missing or wrong API keys
* PASS: sets no-store and nosniff headers
* PASS: validates occurredAt on events

**hardening (applies with or without fault simulation)**

### What is not covered by tests

* The Docker image build and container start.
* The 10 s / 30 s request timeouts (F-04).
* Behaviour with several server replicas, or under sustained load.
* The 100-connection hold cap is tested with a lowered limit of 1 in a unit
  test, not with 100 real sockets.
* Timing tests (`slow`, `timeout`) use 0.5 to 0.7 s margins and could be
  unreliable on a heavily loaded CI machine.
