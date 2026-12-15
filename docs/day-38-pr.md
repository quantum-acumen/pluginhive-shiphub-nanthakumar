# Day 38 — Serve a fast order-status dashboard

## Summary

- Serve the seller's order-status list from the indexed MongoDB `order_status_view` collection through `GET /dashboard/orders`.
- Project durable order and shipment changes in the background. Revisions make replay safe, and an ownership fence prevents the old seller from seeing a transferred order while the projection catches up.
- Expose projection lag in Prometheus and trace each projection step with OpenTelemetry.

## Debug exercise evidence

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

## Verification

- 112 application tests and 37 Carrier Mock tests passed.
- PostgreSQL migration validation, server and client lint, and the production build passed.
- A Chrome smoke test verified that the seller list reads the dashboard API and displays the shipment status, carrier, tracking number, and refreshed status.
- See [README.md](../README.md#observe-projection-lag-locally) for the reproduction steps.
