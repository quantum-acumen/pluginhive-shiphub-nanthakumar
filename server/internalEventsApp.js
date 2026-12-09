import { timingSafeEqual } from 'node:crypto'
import express from 'express'
import { errorHandler } from './middleware/errorHandler.js'

const eventPath = '/internal/events/shipment-status'

export function createInternalEventsApp({ internalEventSecret, publishShipmentUpdate }) {
  if (!internalEventSecret) throw new Error('INTERNAL_EVENT_SECRET is required.')
  if (typeof publishShipmentUpdate !== 'function') {
    throw new Error('A shipment update publisher is required.')
  }

  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '16kb', strict: true }))
  app.post(eventPath, (request, response) => {
    const supplied = Buffer.from(request.get('X-ShipHub-Internal-Event') ?? '')
    const expected = Buffer.from(internalEventSecret)
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return response.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'A valid internal event secret is required.' },
      })
    }

    const { sellerId, orderId, orderStatus, shipmentStatus, eventId, occurredAt } = request.body ?? {}
    if (![sellerId, orderId, orderStatus, shipmentStatus, eventId].every(
      (value) => typeof value === 'string' && value.length > 0 && value.length <= 200,
    ) || typeof occurredAt !== 'string' || !Number.isFinite(Date.parse(occurredAt))) {
      return response.status(400).json({
        error: { code: 'INVALID_EVENT', message: 'Shipment status event is invalid.' },
      })
    }

    publishShipmentUpdate({ sellerId, orderId, orderStatus, shipmentStatus, eventId, occurredAt })
    return response.status(202).end()
  })
  app.use((_request, response) => response.status(404).json({
    error: { code: 'NOT_FOUND', message: 'Resource not found.' },
  }))
  app.use(errorHandler)
  return app
}
