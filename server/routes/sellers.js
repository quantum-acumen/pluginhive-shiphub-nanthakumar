import { Router } from 'express'
import { createReferenceController } from '../controllers/referenceController.js'
import { userAdminAuth } from '../middleware/userAdminAuth.js'

export function createSellersRouter(service) {
  const router = Router()
  const controller = createReferenceController(service, 'sellers')
  router.use(userAdminAuth)
  router.get('/', controller.list)
  router.post('/', controller.create)
  router.get('/:id', controller.get)
  router.patch('/:id', controller.update)
  router.delete('/:id', controller.remove)
  return router
}
