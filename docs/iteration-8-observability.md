# Iteration 8 observability and rate cache

## Run locally

The Compose stack includes Redis, Prometheus, Grafana, and Jaeger. To start it, run:

```sh
docker compose up --build -d
```

- Prometheus: <http://localhost:9090/targets> lists Prometheus itself (`localhost:9090/metrics`) and the ShipHub services (`api:4000/metrics` and `tracking-service:4008/metrics`).
- Grafana: <http://localhost:3000/d/shiphub-overview/shiphub-overview>. Sign in with Grafana's initial local credentials (`admin` / `admin`) and set a new password when prompted. The Prometheus data source and **ShipHub Overview** dashboard are provisioned automatically.
- Jaeger: <http://localhost:16686>. Search for `order-service` or `tracking-service`; use a correlation ID from JSON logs to locate related service logs.
- Liveness endpoints: `/health/live`. Readiness endpoints: `/health/ready`; these return 503 when a required database or configured SQS queue is unavailable. `/health` remains a liveness-compatible endpoint.

The Order Service sends W3C `traceparent`/`tracestate` with each SQS envelope. The Tracking Service restores that context before processing and forwards trace headers to the Order Service callback. Both loggers emit JSON with `timestamp`, `level`, `service`, `message`, trace/span IDs when available, and event fields such as `outcome`, `correlationId`, and `eventId`. Logs exclude request bodies and credentials. Main outcomes include `queued`, `received`, `processed`, `duplicate`, `retry`, `tracking_applied`, `rate_cache_hit`, and `rate_cache_miss`.

## Metrics

Both services expose Prometheus text at `/metrics`.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `shiphub_order_creations_total` | Counter | None | Successfully created, non-replayed orders. |
| `shiphub_tracking_events_accepted_total` | Counter | None | Carrier tracking events accepted into SQS; denominator for the tracking SLO. |
| `shiphub_carrier_webhook_processing_duration_seconds` | Histogram | None | Time from queue publication to successful carrier event processing. The `le="30"` bucket supports the first SLO. |
| `shiphub_http_requests_total` | Counter | `service`, `method`, `status` | Total completed HTTP requests. |
| `shiphub_http_errors_total` | Counter | `service`, `method`, `status` | HTTP requests with status 400 or greater. Use `rate(errors[5m]) / rate(requests[5m])` for an error ratio. |
| `shiphub_sqs_queue_messages` | Gauge | `queue`, `state` | Approximate visible and in-flight SQS messages. The Tracking Service refreshes these during polling; the API refreshes the main queue during readiness checks. |
| `shiphub_rate_cache_hits_total`, `shiphub_rate_cache_misses_total` | Counters | None | Redis hit/miss paths for rate shopping. |

Labels exclude request, event, order and user IDs to keep cardinality bounded.

The dashboard shows orders created per minute, p95 carrier webhook processing time including queue wait, HTTP error percentage by service, and visible and in-flight SQS messages. In Prometheus, check **Status → Targets** first. The order and webhook panels need real orders or carrier events before they have data to plot.

### Prometheus alerts

Open [Prometheus Alerts](http://localhost:9090/alerts) to see the local rules and their current states.

- **ShipHubServiceDown** fires when either service's metrics endpoint is unreachable for one minute.
- **ShipHubTrackingQueueBacklog** fires when the main tracking queue has at least 100 visible messages for five minutes.

To test the service alert in local Compose, run `docker compose stop tracking-service` and watch the alert go from **Pending** to **Firing**. Run `docker compose start tracking-service` and wait for the next successful scrape and evaluation to return it to **Inactive**. The alerts are displayed in Prometheus. AWS alarm states are shown separately in CloudWatch.

To view a completed test, open **Graph** and query `ALERTS{alertname="ShipHubServiceDown",job="tracking-service"}` over the time of the outage. The `alertstate` label identifies the pending and firing samples.

## Rate cache

The cache key is `shiphub:rates:v1:<sha256>` over normalized origin/destination, weight, package count, and all three package dimensions. These are the carrier quote inputs. Complete successful results expire after 60 seconds. Partial results and failed requests are never cached. Carrier create/update/delete operations invalidate the rate key namespace. Redis read/write errors fall back to carrier requests; if invalidation cannot reach Redis, the 60-second TTL bounds stale data.

To check a cache hit, request the same order's rates twice with identical dimensions, then query the Prometheus counters or logs for `rate_cache_miss` followed by `rate_cache_hit`. Change a dimension to get a miss. To verify Redis fallback, run `docker compose stop redis`, request rates, then run `docker compose start redis`.

## CloudWatch alarms and first SLO

The existing `infra/aws/tracking-events.yml` stack defines two alarms: source queue visible depth at least 100 for five consecutive one-minute periods, and any visible DLQ message for one one-minute period. Updating the stack creates the alarms; this code change does not deploy or create AWS resources. Confirm alarm states in CloudWatch after deployment. Exercise the DLQ alarm only in a sandbox using a controlled invalid event through the configured redrive path, then remove/redrive the test message and wait for the alarm to return to OK. Queue-depth alarm testing requires a controlled backlog above its threshold; do not generate that backlog in production.

First SLO: **99% of accepted carrier tracking events are processed successfully within 30 seconds, measured over a rolling 7-day window.** The SLI is accepted events completed within 30 seconds divided by all accepted carrier events. A Prometheus ratio is:

```promql
sum(increase(shiphub_carrier_webhook_processing_duration_seconds_bucket{le="30"}[7d]))
/
sum(increase(shiphub_tracking_events_accepted_total[7d]))
```

The error budget is 1% per 7-day window. SQS enqueue success increments the denominator once; worker completion contributes to the histogram, and retries do not count as separate accepted events. Messages still pending or moved to the DLQ consume the error budget by remaining in the denominator without a successful completion sample.
