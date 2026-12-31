import { Router } from 'express'
import { asyncHandler } from '../controllers/asyncHandler.js'
import { createRateLimiter } from '../middleware/rateLimit.js'

export function createLocationsRouter(authenticate, service) {
  const router = Router()
  router.use(createRateLimiter({ limit: 120, windowMs: 60_000 }), authenticate)
  router.get('/states', asyncHandler(async (_request, response) => response.json(await service.states())))
  router.get('/cities', asyncHandler(async (request, response) =>
    response.json(await service.cities(request.query.stateId, request.query.q))))
  router.get('/pincode/:pincode', asyncHandler(async (request, response) => response.json(await service.pincode(request.params.pincode))))
  return router
}
