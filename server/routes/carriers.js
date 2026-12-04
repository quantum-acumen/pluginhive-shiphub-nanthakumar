import { Router } from 'express'
import { createReferenceController } from '../controllers/referenceController.js'

export function createCarriersRouter(service) {
  const router = Router()
  const controller = createReferenceController(service, 'carriers')
  router.get('/', controller.list)
  router.post('/', controller.create)
  router.get('/:id', controller.get)
  router.patch('/:id', controller.update)
  router.delete('/:id', controller.remove)
  return router
}
