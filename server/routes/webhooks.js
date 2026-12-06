import { Router } from 'express'
import { asyncHandler } from '../controllers/asyncHandler.js'
import { carrierWebhookAuth } from '../middleware/carrierWebhookAuth.js'
import { createRateLimiter } from '../middleware/rateLimit.js'

export function createWebhookRouter(shipmentService) {
  const router = Router()
  const eventLimiter = createRateLimiter({ limit: 120, windowMs: 60 * 1000 })
  router.post(
    '/carriers/:carrierCode',
    eventLimiter,
    carrierWebhookAuth,
    asyncHandler(async (request, response) => {
      const result = await shipmentService.processCarrierEvent(
        request.body,
        request.params.carrierCode,
      )
      response.status(200).json(result)
    }),
  )
  return router
}
