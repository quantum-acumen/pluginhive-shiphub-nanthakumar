import { jest } from '@jest/globals'
import { recordOrderCreated, recordTrackingEventAccepted, recordHttpRequest, recordHttpError, observeWebhookDuration, setQueueDepth, renderMetrics } from '../../../observability/metrics.js'
import { rateCacheKey } from '../../services/rateCache.js'
import { createReferenceService } from '../../services/referenceService.js'

test('rate cache key includes normalized route and every package input', () => {
  const shipment = {
    origin: 'Austin, TX', destination: 'Dallas, TX', weightKg: 8, packageCount: 2,
    dimensions: { lengthCm: 30, widthCm: 20, heightCm: 15 },
  }
  expect(rateCacheKey(shipment)).toBe(rateCacheKey({ ...shipment, origin: ' austin, tx ' }))
  expect(rateCacheKey(shipment)).not.toBe(rateCacheKey({ ...shipment, dimensions: { ...shipment.dimensions, heightCm: 16 } }))
  expect(rateCacheKey(shipment)).not.toBe(rateCacheKey({ ...shipment, packageCount: 1 }))
})

test('carrier mutations invalidate cached rate quotes', async () => {
  const invalidateRates = jest.fn(async () => {})
  const id = 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a'
  const repository = {
    createCarrier: jest.fn(async () => ({ id })),
    updateCarrier: jest.fn(async () => ({ id })),
    deleteCarrier: jest.fn(async () => true),
  }
  const service = createReferenceService(repository, { invalidateRates })
  await service.createCarrier({ name: 'SwiftShip', code: 'swiftship', trackingUrlTemplate: 'https://carrier.example/track/{trackingNumber}', contactEmail: 'ops@example.test', phone: '555-0100' })
  await service.updateCarrier(id, { name: 'SwiftShip Express' })
  await service.deleteCarrier(id)
  expect(invalidateRates).toHaveBeenCalledTimes(3)
})

test('Prometheus output includes bounded order, webhook, error, and queue metrics', () => {
  recordOrderCreated()
  recordTrackingEventAccepted()
  recordHttpRequest('order-service', 'POST', 201)
  recordHttpError('order-service', 'POST', 503)
  observeWebhookDuration(0.4)
  setQueueDepth('main', 3, 1)
  const metrics = renderMetrics()
  expect(metrics).toContain('shiphub_order_creations_total 1')
  expect(metrics).toContain('shiphub_tracking_events_accepted_total 1')
  expect(metrics).toContain('shiphub_http_errors_total{service="order-service",method="POST",status="503"} 1')
  expect(metrics).toContain('shiphub_carrier_webhook_processing_duration_seconds_bucket{le="0.5"} 1')
  expect(metrics).toContain('shiphub_sqs_queue_messages{queue="main",state="visible"} 3')
  expect(metrics).not.toMatch(/correlationId|orderId|userId/)
})
