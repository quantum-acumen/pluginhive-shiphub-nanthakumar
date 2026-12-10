import { Router } from 'express'
import { randomUUID } from 'node:crypto'
import { asyncHandler } from '../controllers/asyncHandler.js'
import { createCarrierWebhookAuth } from '../middleware/carrierWebhookAuth.js'
import { createRateLimiter } from '../middleware/rateLimit.js'
import { eventStatuses } from '../constants/constant.js'
import { HttpError } from '../errors.js'
import { logger } from '../logger.js'

export function createWebhookRouter(
  shipmentService,
  authenticate = createCarrierWebhookAuth(),
  enqueueCarrierEvent,
) {
  const router = Router()
  const eventLimiter = createRateLimiter({ limit: 120, windowMs: 60 * 1000 })
  router.post(
    '/carriers/:carrierCode',
    eventLimiter,
    authenticate,
    asyncHandler(async (request, response) => {
      if (enqueueCarrierEvent) {
        const event = request.body
        if (
          !event || typeof event !== 'object' || Array.isArray(event) ||
          !/^[a-z0-9-]{2,40}$/i.test(request.params.carrierCode) ||
          typeof event.eventId !== 'string' || !event.eventId.trim() || event.eventId.length > 128 ||
          typeof event.trackingNumber !== 'string' || !event.trackingNumber.trim() || event.trackingNumber.length > 80 ||
          !Object.hasOwn(eventStatuses, event.eventType) ||
          typeof event.occurredAt !== 'string' || !Number.isFinite(Date.parse(event.occurredAt)) ||
          Date.parse(event.occurredAt) > Date.now() + 5 * 60 * 1000 ||
          (event.message !== undefined && (typeof event.message !== 'string' || event.message.length > 240))
        ) {
          throw new HttpError(400, 'INVALID_CARRIER_EVENT', 'Carrier tracking event is invalid.')
        }
        const correlationId = request.get('X-Correlation-ID')
        const safeCorrelationId = typeof correlationId === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(correlationId)
          ? correlationId
          : randomUUID()
        let queued
        try {
          queued = await enqueueCarrierEvent(
            event,
            request.params.carrierCode,
            safeCorrelationId,
          )
        } catch (error) {
          logger.error(JSON.stringify({
            service: 'carrier-webhook',
            outcome: 'queue_failed',
            eventId: event.eventId,
            carrierCode: request.params.carrierCode,
            correlationId: safeCorrelationId ?? null,
            errorCode: error?.name ?? 'SQS_SEND_FAILED',
          }))
          throw new HttpError(
            503,
            'TRACKING_QUEUE_UNAVAILABLE',
            'The tracking event could not be queued. The carrier should retry.',
          )
        }
        logger.info(JSON.stringify({
          service: 'carrier-webhook',
          outcome: 'queued',
          eventId: event.eventId,
          carrierCode: request.params.carrierCode,
          sqsMessageId: queued.messageId ?? null,
          correlationId: safeCorrelationId ?? null,
        }))
        response.status(202).json({ accepted: true, eventId: event.eventId, messageId: queued.messageId })
        return
      }
      const result = await shipmentService.processCarrierEvent(
        request.body,
        request.params.carrierCode,
      )
      response.status(200).json(result)
    }),
  )
  return router
}
