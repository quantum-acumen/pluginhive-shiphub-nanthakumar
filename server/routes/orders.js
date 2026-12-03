import { Router } from 'express'
import { createOrderController } from '../controllers/orderController.js'

export function createOrdersRouter(service) {
  const router = Router()
  const controller = createOrderController(service)
  router.get('/', controller.list)
  router.post('/', controller.create)
  router.patch('/:id/status', controller.updateStatus)
  router.get('/:id', controller.get)
  return router
}
