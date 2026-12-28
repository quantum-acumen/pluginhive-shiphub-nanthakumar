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
  processCarrierEvent = (event, carrierCode) => shipmentService.processCarrierEvent(event, carrierCode),
) {
  const router = Router()
  const eventLimiter = createRateLimiter({ limit: 120, windowMs: 60 * 1000 })
  router.post(
    '/carriers/:carrierCode',
    eventLimiter,
    authenticate,
    asyncHandler(async (request, response) => {
      // Tracking Step 02 -> After webhook authentication, validate and enqueue the carrier event when SQS is configured.
      if (enqueueCarrierEvent) {
        const event = request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? { ...request.body, eventType: typeof request.body.eventType === 'string' ? request.body.eventType.trim().toUpperCase() : undefined }
          : null
        if (
          !event || typeof event !== 'object' || Array.isArray(event) ||
          !/^[a-z0-9_-]{1,40}$/i.test(request.params.carrierCode) ||
          typeof event.eventId !== 'string' || !event.eventId.trim() || event.eventId.length > 128 ||
          typeof event.trackingNumber !== 'string' || !event.trackingNumber.trim() || event.trackingNumber.length > 80 ||
          !Object.hasOwn(eventStatuses, event.eventType) ||
          typeof event.occurredAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(event.occurredAt) ||
          !Number.isFinite(Date.parse(event.occurredAt)) ||
          Date.parse(event.occurredAt) > Date.now() + 5 * 60 * 1000 ||
          (event.message !== undefined && (typeof event.message !== 'string' || !event.message.trim() || event.message.length > 240))
        ) {
          throw new HttpError(400, 'INVALID_CARRIER_EVENT', 'Carrier tracking event is invalid.')
        }
        const correlationId = request.correlationId ?? request.get('X-Correlation-ID')
        const safeCorrelationId = typeof correlationId === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(correlationId)
          ? correlationId
          : randomUUID()
        let queued
        try {
          queued = await enqueueCarrierEvent(
            event,
            request.params.carrierCode.toLowerCase(),
            safeCorrelationId,
          )
        } catch (error) {
          logger.error('Carrier webhook could not be queued', {
            outcome: 'queue_failed',
            eventId: event.eventId,
            carrierCode: request.params.carrierCode,
            correlationId: safeCorrelationId ?? null,
            errorCode: error?.name ?? 'SQS_SEND_FAILED',
            error,
          })
          throw new HttpError(
            503,
            'TRACKING_QUEUE_UNAVAILABLE',
            'The tracking event could not be queued. The carrier should retry.',
          )
        }
        logger.info('Carrier webhook queued', {
          outcome: 'queued',
          eventId: event.eventId,
          carrierCode: request.params.carrierCode,
          sqsMessageId: queued.messageId ?? null,
          correlationId: safeCorrelationId ?? null,
        })
        response.status(202).json({ accepted: true, eventId: event.eventId, messageId: queued.messageId })
        return
      }
      // Tracking Step 02B -> Without a queue, apply the carrier event synchronously and return its result.
      const result = await processCarrierEvent(
        request.body,
        request.params.carrierCode,
      )
      response.status(200).json(result)
    }),
  )
  return router
}
