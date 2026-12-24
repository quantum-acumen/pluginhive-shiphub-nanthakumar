import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deliveryLogs, deliveryMetrics, deliveryTrace } from '../verification/verify.mjs'

const services = ['order-service', 'tracking-service', 'carrier-mock']
const delivery = { correlationId: 'verification-123', eventId: 'delivery-123', startedAt: 1_800_000_000_000 }
const traceId = '1-deadbeef-0123456789abcdef01234567'
const logs = services.map((service, i) => ({ events: [{
  timestamp: delivery.startedAt + 2,
  message: JSON.stringify({
    service, correlationId: delivery.correlationId,
    eventId: i === 1 ? 'carrier:' + delivery.eventId : delivery.eventId,
    outcome: 'verification_delivery', observedAt: delivery.startedAt + i + 1,
  }),
}] }))

test('logs require the delivery record from every service', () => {
  assert.deepEqual(deliveryLogs(logs, delivery).missing, [])
  assert.deepEqual(deliveryLogs([logs[0], { events: [] }, logs[2]], delivery).missing, ['tracking-service'])
  assert.equal(deliveryLogs(logs, { ...delivery, correlationId: 'unrelated' }).missing.length, 3)
})

test('traces require each service in the indexed delivery trace', () => {
  const segments = services.map((service, i) => ({ Document: JSON.stringify({
    name: i === 1 ? 'tracking.process' : service, id: 'span' + i, annotations: { correlationId: delivery.correlationId },
  }) }))
  const traces = [{ Id: traceId, Segments: segments }]
  const summaries = [{ Id: traceId }]
  assert.deepEqual(deliveryTrace(traceId, summaries, traces, delivery.correlationId).missing, [])
  assert.deepEqual(deliveryTrace(traceId, summaries, [{ Id: traceId, Segments: segments.slice(0, 2) }],
    delivery.correlationId).missing, ['carrier-mock'])
  assert.deepEqual(deliveryTrace(traceId, [], traces, delivery.correlationId).missing, ['correlation annotation for delivery trace'])
})

test('metrics reject missing datapoints and observations from other runs', () => {
  const { evidence } = deliveryLogs(logs, delivery)
  const results = services.map((name, i) => ({ Id: 'service' + i, StatusCode: 'Complete',
    Values: [evidence[name].observedAt], Timestamps: [new Date(delivery.startedAt).toISOString()] }))
  assert.deepEqual(deliveryMetrics(results, evidence, delivery.startedAt).missing, [])
  assert.deepEqual(deliveryMetrics(results.slice(1), evidence, delivery.startedAt).missing, ['order-service'])
  results[1].Values[0]++
  results[2].Timestamps[0] = new Date(delivery.startedAt - 120_000).toISOString()
  assert.deepEqual(deliveryMetrics(results, evidence, delivery.startedAt).missing, ['tracking-service', 'carrier-mock'])
})
