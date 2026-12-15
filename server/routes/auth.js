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
  const rateLimiter = createRateLimiter({ limit: 10, windowMs: 15 * 60 * 1000 })
   const authenticate = createSellerAuth(service)

  router.post('/register', preventCaching, rateLimiter, controller.register)
  router.post('/login', preventCaching, rateLimiter, controller.login)
  router.post('/password/change', preventCaching, rateLimiter, controller.changePassword)
  router.get('/me', authenticate, controller.currentUser)
  return router
}
