import { adminActor } from '../middleware/adminAuth.js'
import { Router } from 'express'
import { HttpError } from '../errors.js'
import { asyncHandler } from '../controllers/asyncHandler.js'
import { createReferenceController } from '../controllers/referenceController.js'
import { createUserAdminAuth } from '../middleware/userAdminAuth.js'

export function createCarriersRouter(service, authenticate = createUserAdminAuth(), authenticateUser, rateConfigurations, rateAdminAuth = authenticate) {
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
  if (rateConfigurations) {
    if (rateConfigurations.getRateCard) {
      router.get('/:id/rate-card', rateAdminAuth, asyncHandler(async (request, response) => {
        response.set('Cache-Control', 'no-store').json({ data: await rateConfigurations.getRateCard(request.params.id) })
      }))
    }
    // Rate Configuration Step 02 -> Require an admin JWT before handling configuration requests.
    const path = '/:id/rate-configurations'
    router.get(path, rateAdminAuth, asyncHandler(async (request, response) => {
      response.set('Cache-Control', 'no-store').json(await rateConfigurations.list(request.params.id, request.query))
    }))
    router.post(path, rateAdminAuth, asyncHandler(async (request, response) => {
      response.status(201).json(await rateConfigurations.save(request.params.id, request.body, adminActor(request.auth)))
    }))
    router.patch(path + '/:configurationId', rateAdminAuth, asyncHandler(async (request, response) => {
      const { id, configurationId } = request.params
      response.json(await rateConfigurations.save(id, request.body, adminActor(request.auth), configurationId))
    }))
    router.get(path + '/:configurationId/history', rateAdminAuth, asyncHandler(async (request, response) => {
      const { id, configurationId } = request.params
      response.set('Cache-Control', 'no-store').json({ data: await rateConfigurations.history(id, configurationId, request.query) })
    }))
  }
  router.use(authenticate)
  router.get('/', asyncHandler(async (request, response, next) => {
    if (!Object.keys(request.query).length || !service.listCarriersPage) return next()
    response.set('Cache-Control', 'no-store').json(await service.listCarriersPage(request.query))
  }), controller.list)
  router.post('/', controller.create)
  router.get('/:id', controller.get)
  router.patch('/:id', controller.update)
  router.delete('/:id', controller.remove)
  return router
}
