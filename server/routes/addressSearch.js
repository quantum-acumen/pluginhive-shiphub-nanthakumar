import { Router } from 'express'
import { asyncHandler } from '../controllers/asyncHandler.js'
import { HttpError } from '../errors.js'
import { createRateLimiter } from '../middleware/rateLimit.js'

export function createAddressSearchRouter(authenticate, service) {
  const router = Router()
  router.post('/suggestions', (_request, response, next) => {
    response.set('Cache-Control', 'private, no-store')
    next()
  }, authenticate, createRateLimiter({ limit: 40, windowMs: 60_000 }), asyncHandler(async (request, response) => {
    if (typeof request.body?.query !== 'string' || Object.keys(request.body).length !== 1) {
      throw new HttpError(400, 'INVALID_ADDRESS_SEARCH', 'Enter an address to search.')
    }
    if (!service) throw new HttpError(503, 'ADDRESS_SEARCH_UNAVAILABLE', 'Address suggestions are unavailable.')
    const controller = new AbortController()
    const close = () => controller.abort()
    response.once('close', close)
    try {
      const suggestions = await service.search(request.body.query, { signal: controller.signal })
      if (!controller.signal.aborted) response.json(suggestions)
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      response.off('close', close)
    }
  }))
  return router
}
