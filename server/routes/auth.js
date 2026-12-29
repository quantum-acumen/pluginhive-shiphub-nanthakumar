import { Router } from 'express'
import { createAuthController } from '../controllers/authController.js'
import { createSellerAuth } from '../middleware/sellerAuth.js'

function preventCaching(_request, response, next) {
  response.set('Cache-Control', 'no-store')
  next()
}

export function createAuthRouter(service, loginCredentials, limits) {
  const router = Router()
  const controller = createAuthController(service, loginCredentials)
  const authenticate = createSellerAuth(service)

  router.post('/login', preventCaching, limits.login, controller.login)
  router.post('/password/change', preventCaching, limits.changePassword, controller.changePassword)
  router.get('/me', authenticate, controller.currentUser)
  return router
}
