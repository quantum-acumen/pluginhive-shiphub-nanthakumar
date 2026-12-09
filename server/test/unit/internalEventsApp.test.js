import { jest } from '@jest/globals'
import request from 'supertest'
import { createApp } from '../../app.js'
import { createInternalEventsApp } from '../../internalEventsApp.js'

const secret = 'internal-event-secret-for-tests-123456'

const event = {
  sellerId: 'seller-1',
  orderId: 'order-1',
  orderStatus: 'In Transit',
  shipmentStatus: 'PickedUp',
  eventId: 'event-1',
  occurredAt: '2026-12-09T08:00:00.000Z',
}

test('internal shipment notifications are not exposed on the public API app', async () => {
  const app = createApp({})
  const response = await request(app)
    .post('/internal/events/shipment-status')
    .set('X-ShipHub-Internal-Event', secret)
    .send(event)

  expect(response.status).toBe(404)
})

test('internal listener rejects requests without the shared secret', async () => {
  const publishShipmentUpdate = jest.fn()
  const app = createInternalEventsApp({ internalEventSecret: secret, publishShipmentUpdate })

  const response = await request(app)
    .post('/internal/events/shipment-status')
    .send(event)

  expect(response.status).toBe(401)
  expect(publishShipmentUpdate).not.toHaveBeenCalled()
})

test('internal listener validates and publishes shipment notifications', async () => {
  const publishShipmentUpdate = jest.fn()
  const app = createInternalEventsApp({ internalEventSecret: secret, publishShipmentUpdate })

  const accepted = await request(app)
    .post('/internal/events/shipment-status')
    .set('X-ShipHub-Internal-Event', secret)
    .send(event)

  expect(accepted.status).toBe(202)
  expect(publishShipmentUpdate).toHaveBeenCalledWith(event)

  const invalid = await request(app)
    .post('/internal/events/shipment-status')
    .set('X-ShipHub-Internal-Event', secret)
    .send({ ...event, occurredAt: 'invalid' })

  expect(invalid.status).toBe(400)
  expect(publishShipmentUpdate).toHaveBeenCalledTimes(1)
})
