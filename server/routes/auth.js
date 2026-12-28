import { Router } from 'express'
import { createAuthController } from '../controllers/authController.js'
import { createAuthRateLimiters } from '../middleware/authRateLimit.js'
import { createSellerAuth } from '../middleware/sellerAuth.js'

function preventCaching(_request, response, next) {
  response.set('Cache-Control', 'no-store')
  next()
}

export function createAuthRouter(service, loginCredentials, redis) {
  const router = Router()
  const controller = createAuthController(service, loginCredentials)
  const limits = createAuthRateLimiters(redis)
  const authenticate = createSellerAuth(service)

  router.post('/register', preventCaching, limits.register, controller.register)
  router.post('/login', preventCaching, limits.login, controller.login)
  router.post('/password/change', preventCaching, limits.changePassword, controller.changePassword)
  router.get('/me', authenticate, controller.currentUser)
  return router
}
