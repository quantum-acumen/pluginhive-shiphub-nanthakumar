import { Router } from 'express'
import { asyncHandler } from '../controllers/asyncHandler.js'
import { createRateLimiter } from '../middleware/rateLimit.js'
import { bearerToken } from '../utils/jwt.js'

export function createPasswordResetRouter(service, credentials) {
  const router = Router()
  const requestLimiter = createRateLimiter({ limit: 5, windowMs: 15 * 60 * 1000 })
  const tokenLimiter = createRateLimiter({ limit: 15, windowMs: 15 * 60 * 1000 })
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store')
    response.set('Referrer-Policy', 'no-referrer')
    next()
  })
  // Password Reset Step 01 -> Rate-limit public requests and return the same message for all eligible-looking email addresses.
  router.post('/request', requestLimiter, asyncHandler(async (request, response) => {
    await service.request(request.body)
    response.status(202).json({ message: 'If the email belongs to an eligible seller, an administrator will review the request.' })
  }))
  router.get('/validate', tokenLimiter, asyncHandler(async (request, response) => {
    await service.validate(bearerToken(request.get('Authorization')))
    response.status(204).end()
  }))
  router.post('/complete', tokenLimiter, asyncHandler(async (request, response) => {
    // Password Reset Step 05 -> Decrypt the two passwords using the reset token as part of the encryption label.
    const token = bearerToken(request.get('Authorization'))
    await service.complete(token, await credentials.decryptPasswordChange(request.body, token))
    response.status(204).end()
  }))
  return router
}

export function createPasswordResetAdminRouter(service, authenticate) {
  const router = Router()
  router.use(authenticate)
  router.get('/', asyncHandler(async (request, response) => {
    response.set('Cache-Control', 'no-store').json(await service.list(request.query))
  }))
  router.patch('/:id', asyncHandler(async (request, response) => {
    response.set('Cache-Control', 'no-store').json(await service.review(request.params.id, request.body, request.auth.userId))
  }))
  return router
}
