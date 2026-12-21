import { recordOrderCreated, recordTrackingEventAccepted, recordHttpRequest, recordHttpError, observeWebhookDuration, setQueueDepth, renderMetrics } from '../../../observability/metrics.js'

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
