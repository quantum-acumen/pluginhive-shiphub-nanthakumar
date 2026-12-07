import { Router } from 'express'
import { createUserController } from '../controllers/userController.js'
import { createUserAdminAuth } from '../middleware/userAdminAuth.js'

export function createUsersRouter(service, authenticate = createUserAdminAuth()) {
  const router = Router()
  const controller = createUserController(service)
  router.use(authenticate)
  router.get('/', controller.list)
  router.post('/', controller.create)
  router.get('/:id', controller.get)
  router.patch('/:id', controller.update)
  router.delete('/:id', controller.remove)
  return router
}
