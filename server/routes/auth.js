import { Router } from 'express'
import { createAuthController } from '../controllers/authController.js'
import { createRateLimiter } from '../middleware/rateLimit.js'
import { createSellerAuth } from '../middleware/sellerAuth.js'

function preventCaching(_request, response, next) {
  response.set('Cache-Control', 'no-store')
  next()
}

export function createAuthRouter(service, loginCredentials) {
  const router = Router()
  const controller = createAuthController(service, loginCredentials)
  const loginLimiter = createRateLimiter({ limit: 10, windowMs: 15 * 60 * 1000 })
  const passwordChangeLimiter = createRateLimiter({ limit: 10, windowMs: 15 * 60 * 1000 })
  const authenticate = createSellerAuth(service)

  router.post('/register', preventCaching, loginLimiter, controller.register)
  router.post('/login', preventCaching, loginLimiter, controller.login)
  router.post('/password/change', preventCaching, passwordChangeLimiter, controller.changePassword)
  router.get('/me', authenticate, controller.currentUser)
  return router
}
