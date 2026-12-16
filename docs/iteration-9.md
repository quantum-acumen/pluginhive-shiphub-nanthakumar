# Day 38 and Day 39

## Day 38 order-status dashboard

### Summary

- Serve the seller's order-status list from the indexed MongoDB `order_status_view` collection through `GET /dashboard/orders`.
- Project durable order and shipment changes in the background. Revisions make replay safe, and an ownership fence prevents the old seller from seeing a transferred order while the projection catches up.
- Expose projection lag in Prometheus and trace each projection step with OpenTelemetry.

### Debug exercise evidence

Captured from the Order Service, Carrier Mock, and isolated local databases. The dashboard responses below show the first row of the paginated result.

```text
GET /dashboard/orders before delay: {"orderNumber":"SH-2026-3DCE22B4","orderStatus":"Pending","shipmentStatus":"Manifested","carrierName":"SwiftShip","trackingNumber":"TRK-2879B5A67C92117F8921"}
PATCH shipment status with PROJECTION_DELAY_MS=5000: PickedUp
GET /dashboard/orders immediately after PATCH: {"orderNumber":"SH-2026-3DCE22B4","orderStatus":"Pending","shipmentStatus":"Manifested","carrierName":"SwiftShip","trackingNumber":"TRK-2879B5A67C92117F8921"}
shiphub_projection_lag_seconds 1.124
shiphub_projection_lag_seconds 2.227
GET /dashboard/orders during delay: {"orderNumber":"SH-2026-3DCE22B4","orderStatus":"Pending","shipmentStatus":"Manifested","carrierName":"SwiftShip","trackingNumber":"TRK-2879B5A67C92117F8921"}
GET /dashboard/orders after restart with PROJECTION_DELAY_MS=0: {"orderNumber":"SH-2026-3DCE22B4","orderStatus":"In Transit","shipmentStatus":"PickedUp","carrierName":"SwiftShip","trackingNumber":"TRK-2879B5A67C92117F8921"}
shiphub_projection_lag_seconds 0
Projection trace ID: cf805030751b1d6d8bf9d9c82f42bdf9
```

Successful OpenTelemetry spans from the same trace, exported locally to the console.

```text
service.name = order-service
traceId = cf805030751b1d6d8bf9d9c82f42bdf9

dashboard.projection.apply
  projection.event_type = 'ShipmentStatusChanged'
  projection.source = 'shipment'
  projection.revision = 3
  projection.lag_seconds = 3.142

dashboard.projection.apply
  projection.event_type = 'OrderStatusChanged'
  projection.source = 'order'
  projection.revision = 2
  projection.lag_seconds = 3.135
```

### Verification

- 112 application tests and 37 Carrier Mock tests passed.
- PostgreSQL migration validation, server and client lint, and the production build passed.
- A Chrome smoke test verified that the seller list reads the dashboard API and displays the shipment status, carrier, tracking number, and refreshed status.
- See [README.md](../README.md#observe-projection-lag-locally) for the reproduction steps.

## Day 39 order search

### Summary

- Extend the existing order search API with indexed MongoDB filters for status, shipment carrier, tracking number, and shipment date.
- Add local OpenSearch for typo-tolerant customer and product searches. Order events feed the index, and MongoDB checks seller access again before an order is returned.
- Expose indexing lag in Prometheus and Grafana. Keep OpenSearch out of production for now. See the [Day 39 ADR](#keep-opensearch-local-for-order-search).

### MongoDB filter and execution plans

The Order API ran against an isolated Docker Compose MongoDB, PostgreSQL, and OpenSearch stack. The filtered response and `explain("executionStats")` summaries are from the same fixture.

```text
GET /search/orders?status=Pending&dateFrom=2026-12-16&dateTo=2026-12-16&carrier=swiftship&trackingNumber=TRK-DAY39-9D16DC9D
{"results":[{"orderNumber":"SH-2026-86C70108","customerName":"Amelia Rivera","productName":"Copper Mug","status":"Pending","shipmentDate":"2026-12-16"}],"total":1}

Order.find().explain("executionStats")
{"indexes":["sellerId_1_status_1_shipmentDate_-1__id_-1"],"returned":1,"keysExamined":1,"documentsExamined":1}

Shipment.aggregate().explain("executionStats")
{"indexes":["trackingNumber_1"],"returned":1,"keysExamined":1,"documentsExamined":1,"lookupIndexes":["sellerId_1_status_1_shipmentDate_-1__id_-1"]}

Carrier-only shipment cursor
{"indexes":["carrierCode_1"],"returned":1,"keysExamined":1,"documentsExamined":1}
```

### Free-text search and indexing lag

Two sellers each created an order for Amelia Rivera and Ceramic Kettle. The first seller searched with a misspelled product name and passed the other seller's ID as a query parameter. Only the signed-in seller's order was returned. The misspelled customer name matched the same order.

```text
GET /search/orders?q=ketle&sellerId=<other-seller>
{"results":[{"orderNumber":"SH-2026-A3E943F0","customerName":"Amelia Rivera","productName":"Ceramic Kettle","status":"Pending","shipmentDate":"2026-12-16"}],"total":1}

GET /search/orders?q=Amela
{"results":[{"orderNumber":"SH-2026-A3E943F0","customerName":"Amelia Rivera","productName":"Ceramic Kettle","status":"Pending","shipmentDate":"2026-12-16"}],"total":1}
```

With `SEARCH_INDEX_DELAY_MS=3200`, `/metrics` showed the backlog aging after the orders were created and clearing once the typo searches succeeded.

```text
shiphub_search_index_lag_seconds 0
POST /api/v1/orders SH-2026-A3E943F0 SH-2026-D98A9541
shiphub_search_index_lag_seconds 0.337
shiphub_search_index_lag_seconds 0.642
shiphub_search_index_lag_seconds 0.945
shiphub_search_index_lag_seconds 0
```

An edit became searchable under the updated product name. Reassignment immediately hid the stale hit from the previous owner, and the new owner found it after indexing. Deletion removed the document's searchable fields and left a versioned tombstone.

### Verification

- `GET /health/ready` and `GET /` returned HTTP 200 from the running API and built frontend.
- 113 application tests passed across 17 suites, including MongoDB/PostgreSQL integration and shipping E2E tests. All 37 Carrier Mock tests passed.
- Server lint, client lint, the frontend build, PostgreSQL schema validation, and local Compose configuration validation passed.

### Keep OpenSearch local for order search

**ADR 039** · Accepted for Day 39

ShipHub does not need OpenSearch in production today. Its order workflow mainly looks up IDs and filters structured fields. MongoDB's indexes let it seek to a tracking number or scan the relevant ranges for a seller, order status, and shipment date. MongoDB remains the source of truth, so a recent order change is available to filter queries as soon as it is committed. The running service can use these filters with OpenSearch disabled.

An inverted index maps terms to the documents that contain them. OpenSearch's standard analyzer tokenizes and lowercases customer and product names. Its explicit mapping selects analyzed `text` for those names and `keyword` for exact values such as seller ID and status. Relevance scoring ranks matches, and automatic fuzziness can match a term with a small spelling error. Search is eventually consistent. The indexer waits for a refresh before acknowledging an order event, since a refresh makes the indexed document visible to queries. Keeping the extra index adds operating costs, an indexing backlog, and recovery work. [OpenSearch index and refresh documentation](https://docs.opensearch.org/latest/api-reference/document-apis/index-document/)

Revisit if sellers need typo-tolerant, relevance-ranked customer and product discovery as a regular workflow and a trial on representative order data shows a material improvement in finding the intended order. Use a concrete acceptance bar for that trial: at least a 15-percentage-point improvement in top-five success on representative seller queries, with p95 search latency below 250 ms and p95 event-to-search visibility below 5 seconds.
