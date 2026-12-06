import { Router } from 'express'
import { createAuthController } from '../controllers/authController.js'
import { createRateLimiter } from '../middleware/rateLimit.js'
import { createSellerAuth } from '../middleware/sellerAuth.js'

export function createAuthRouter(service) {
  const router = Router()
  const controller = createAuthController(service)
  const loginLimiter = createRateLimiter({ limit: 10, windowMs: 15 * 60 * 1000 })
  const authenticate = createSellerAuth(service)

  router.post('/register', loginLimiter, controller.register)
  router.post('/login', loginLimiter, controller.login)
  router.get('/me', authenticate, controller.currentUser)
  return router
}
