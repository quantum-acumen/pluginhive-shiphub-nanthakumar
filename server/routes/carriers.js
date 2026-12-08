import { Router } from 'express'
import { createReferenceController } from '../controllers/referenceController.js'
import { createUserAdminAuth } from '../middleware/userAdminAuth.js'

export function createCarriersRouter(service, authenticate = createUserAdminAuth()) {
  const router = Router()
  const controller = createReferenceController(service, 'carriers')
  router.use(authenticate)
  router.get('/', controller.list)
  router.post('/', controller.create)
  router.get('/:id', controller.get)
  router.patch('/:id', controller.update)
  router.delete('/:id', controller.remove)
  return router
}
