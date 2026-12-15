import { Router } from 'express'
import { HttpError } from '../errors.js'
import { asyncHandler } from '../controllers/asyncHandler.js'
import { createReferenceController } from '../controllers/referenceController.js'
import { createUserAdminAuth } from '../middleware/userAdminAuth.js'

export function createCarriersRouter(service, authenticate = createUserAdminAuth(), authenticateUser) {
  const router = Router()
  const controller = createReferenceController(service, 'carriers')
  if (authenticateUser) {
    router.get('/permitted', authenticateUser, asyncHandler(async (request, response) => {
      if (request.auth.role !== 'seller' || !request.auth.sellerId) {
        throw new HttpError(403, 'FORBIDDEN', 'Seller access is required.')
      }
      response.json({ data: await service.listPermittedCarriers(request.auth.sellerId) })
    }))
  }
  router.use(authenticate)
  router.get('/', controller.list)
  router.post('/', controller.create)
  router.get('/:id', controller.get)
  router.patch('/:id', controller.update)
  router.delete('/:id', controller.remove)
  return router
}
