import { timingSafeEqual } from 'node:crypto'
import express from 'express'
import { errorHandler } from './middleware/errorHandler.js'
import { recordVerifiedDelivery } from '../observability/metrics.js'
import { httpTracingMiddleware } from '../observability/tracing.js'
import { logger } from './logger.js'

const eventPath = '/internal/events/shipment-status'
const carrierEventPath = '/internal/events/carrier'

export function createInternalEventsApp({ internalEventSecret, publishShipmentUpdate, processCarrierEvent }) {
  if (!internalEventSecret) throw new Error('INTERNAL_EVENT_SECRET is required.')
  if (typeof publishShipmentUpdate !== 'function') {
    throw new Error('A shipment update publisher is required.')
  }

  const app = express()
  app.disable('x-powered-by')
  app.use(httpTracingMiddleware('order-service'))
  app.use(express.json({ limit: '16kb', strict: true }))
  const authorized = (request, response) => {
    const supplied = Buffer.from(request.get('X-ShipHub-Internal-Event') ?? '')
    const expected = Buffer.from(internalEventSecret)
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      response.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'A valid internal event secret is required.' },
      })
      return false
    }
    return true
  }
  app.post(eventPath, async (request, response) => {
    if (!authorized(request, response)) return

    const { sellerId, orderId, orderStatus, shipmentStatus, eventId, occurredAt } = request.body ?? {}
    if (![sellerId, orderId, orderStatus, shipmentStatus, eventId].every(
      (value) => typeof value === 'string' && value.length > 0 && value.length <= 200,
    ) || typeof occurredAt !== 'string' || !Number.isFinite(Date.parse(occurredAt))) {
      return response.status(400).json({
        error: { code: 'INVALID_EVENT', message: 'Shipment status event is invalid.' },
      })
    }

    await publishShipmentUpdate({ sellerId, orderId, orderStatus, shipmentStatus, eventId, occurredAt })
    return response.status(202).end()
  })
  if (typeof processCarrierEvent === 'function') {
    app.post(carrierEventPath, async (request, response) => {
      if (!authorized(request, response)) return
      const { carrierCode, event } = request.body ?? {}
      if (typeof carrierCode !== 'string' || !event || typeof event !== 'object' ||
          typeof event.eventId !== 'string' || typeof event.trackingNumber !== 'string' ||
          typeof event.eventType !== 'string' || typeof event.occurredAt !== 'string') {
        return response.status(400).json({ error: { code: 'INVALID_EVENT', message: 'Carrier event is invalid.' } })
      }
      try {
        // Tracking Step 05.1 -> Apply a validated event after checking the private callback secret.
        const result = await processCarrierEvent(event, carrierCode)
        const correlationId = request.get('X-Correlation-ID') ?? null
        const shipment = result.shipment
        if (shipment && !result.historical) {
          const orderStatus = shipment.status === 'Delivered'
            ? 'Delivered'
            : shipment.status === 'Cancelled'
              ? 'Cancelled'
              : 'In Transit'
          await publishShipmentUpdate({
            sellerId: shipment.sellerId,
            orderId: shipment.orderId,
            orderStatus,
            shipmentStatus: shipment.status,
            eventId: event.eventId,
            occurredAt: event.occurredAt,
          })
        }
        if (shipment?.status === 'Delivered' && event.eventType === 'DELIVERED') {
          recordVerifiedDelivery(correlationId, { eventId: event.eventId }, (fields) => logger.info('Delivery applied', fields))
        }
        logger.info('Carrier tracking event applied', { outcome: 'tracking_applied', eventId: event.eventId, correlationId })
        return response.json(result)
      } catch (error) {
        logger.error('Carrier tracking event failed', { outcome: 'tracking_failed', eventId: event.eventId, correlationId: request.get('X-Correlation-ID') ?? null, error })
        const status = Number.isInteger(error.status) ? error.status : 500
        return response.status(status).json({ error: { code: error.code ?? 'TRACKING_PROCESSING_FAILED', message: error.message } })
      }
    })
  }
  app.use((_request, response) => response.status(404).json({
    error: { code: 'NOT_FOUND', message: 'Resource not found.' },
  }))
  app.use(errorHandler)
  return app
}
