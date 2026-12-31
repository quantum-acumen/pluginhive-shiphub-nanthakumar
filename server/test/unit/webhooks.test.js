import { jest } from '@jest/globals'
import express from 'express'
import request from 'supertest'
import { errorHandler } from '../../middleware/errorHandler.js'
import { createWebhookRouter } from '../../routes/webhooks.js'
import { createCarrierEventProcessor } from '../../services/carrierTracking.js'

function createTestApp(enqueueCarrierEvent, processCarrierEvent) {
  const app = express()
  app.use(express.json())
  app.use(
    '/api/v1/webhooks',
    createWebhookRouter(
      {},
      (_request, _response, next) => next(),
      enqueueCarrierEvent,
      processCarrierEvent,
    ),
  )
  app.use(errorHandler)
  return app
}

const validEvent = {
  eventId: 'event-queue-test-1',
  trackingNumber: 'TRACKING-QUEUE-TEST',
  eventType: 'PICKED_UP',
  occurredAt: new Date().toISOString(),
}

test('returns the SQS message ID after accepting a carrier event', async () => {
  const enqueueCarrierEvent = jest.fn(async () => ({ messageId: 'sqs-message-1' }))
  const response = await request(createTestApp(enqueueCarrierEvent))
    .post('/api/v1/webhooks/carriers/swiftship')
    .set('X-Correlation-ID', 'correlation-1')
    .send({ ...validEvent, unusedCarrierMetadata: 'x'.repeat(20_000) })

  expect(response.status).toBe(202)
  expect(response.body).toEqual({
    accepted: true,
    eventId: validEvent.eventId,
    messageId: 'sqs-message-1',
  })
  expect(enqueueCarrierEvent).toHaveBeenCalledWith(
    validEvent,
    'swiftship',
    'correlation-1',
  )
})

test('returns a retryable error when SQS rejects a carrier event', async () => {
  const enqueueCarrierEvent = jest.fn(async () => {
    throw Object.assign(new Error('SQS is unavailable'), {
      name: 'ServiceUnavailable',
    })
  })
  const response = await request(createTestApp(enqueueCarrierEvent))
    .post('/api/v1/webhooks/carriers/swiftship')
    .send(validEvent)

  expect(response.status).toBe(503)
  expect(response.body.error).toMatchObject({
    code: 'TRACKING_QUEUE_UNAVAILABLE',
    message: 'The tracking event could not be queued. The carrier should retry.',
  })
  expect(enqueueCarrierEvent).toHaveBeenCalledTimes(1)
})

test('does not enqueue malformed carrier events', async () => {
  const enqueueCarrierEvent = jest.fn()
  const response = await request(createTestApp(enqueueCarrierEvent))
    .post('/api/v1/webhooks/carriers/swiftship')
    .send({ ...validEvent, trackingNumber: '' })

  expect(response.status).toBe(400)
  expect(response.body.error.code).toBe('INVALID_CARRIER_EVENT')
  expect(enqueueCarrierEvent).not.toHaveBeenCalled()
})

test('projects the direct webhook update before notifying its seller and skips historical events', async () => {
  const calls = []
  const shipment = { orderId: 'order-1', sellerId: 'seller-1', status: 'PickedUp' }
  const applyCarrierEvent = jest.fn(async () => ({ shipment }))
  const api = request(createTestApp(undefined, createCarrierEventProcessor({
    applyCarrierEvent,
    projectShipmentUpdate: async (orderId) => { calls.push(['project', orderId]) },
    publishShipmentUpdate: async (update) => { calls.push(['notify', update]) },
  })))

  await api.post('/api/v1/webhooks/carriers/swiftship').send(validEvent).expect(200)
  expect(applyCarrierEvent).toHaveBeenCalledWith(validEvent, 'swiftship')
  expect(calls).toEqual([
    ['project', shipment.orderId],
    ['notify', { orderId: shipment.orderId, sellerId: shipment.sellerId, shipmentStatus: shipment.status,
      orderStatus: 'In Transit', eventId: validEvent.eventId, occurredAt: validEvent.occurredAt }],
  ])
  applyCarrierEvent.mockResolvedValueOnce({ shipment, historical: true })
  await api.post('/api/v1/webhooks/carriers/swiftship').send(validEvent).expect(200)
  expect(calls).toHaveLength(2)
})
