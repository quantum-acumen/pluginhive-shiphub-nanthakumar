import { adminActor } from '../middleware/adminAuth.js'
import { Router } from 'express'
import { HttpError } from '../errors.js'
import { asyncHandler } from '../controllers/asyncHandler.js'
import { createReferenceController } from '../controllers/referenceController.js'
import { createUserAdminAuth } from '../middleware/userAdminAuth.js'

export function createCarriersRouter(service, authenticate = createUserAdminAuth(), authenticateUser,
  rateAdminAuth = authenticate, baseRates) {
  const router = Router()
  const controller = createReferenceController(service, 'carriers')
  if (authenticateUser) {
    router.get('/permitted', authenticateUser, asyncHandler(async (request, response) => {
      if (request.auth.role !== 'seller' || !request.auth.sellerId) {
        throw new HttpError(403, 'FORBIDDEN', 'Seller access is required.')
      }
      const data = await service.listPermittedCarriers(request.auth.sellerId, { includeServices: true })
      response.set('Cache-Control', 'private, no-store').json({ data })
    }))
  }
  if (baseRates) {
    router.get('/:id/rate-card', rateAdminAuth, asyncHandler(async (request, response) => {
      const rateCard = await baseRates.defaultCard(request.params.id)
      response.set('Cache-Control', 'no-store').json({ data: rateCard })
    }))
    const servicesPath = '/:id/services'
    router.use(servicesPath, rateAdminAuth, (_request, response, next) => {
      response.set('Cache-Control', 'no-store')
      next()
    })
    router.get(servicesPath, asyncHandler(async (request, response) => {
      response.json({ data: await baseRates.listServices(request.params.id) })
    }))
    router.post(servicesPath, asyncHandler(async (request, response) => {
      response.status(201).json(await baseRates.saveService(request.params.id, request.body))
    }))
    router.patch(servicesPath + '/:serviceId', asyncHandler(async (request, response) => {
      const { id, serviceId } = request.params
      response.json(await baseRates.saveService(id, request.body, serviceId))
    }))
    const path = '/:id/rate-card/configurations'
    router.use(path, rateAdminAuth, (_request, response, next) => {
      response.set('Cache-Control', 'no-store')
      next()
    })
    router.get(path, asyncHandler(async (request, response) => {
      response.json(await baseRates.list(request.params.id))
    }))
    router.post(path, asyncHandler(async (request, response) => {
      response.status(201).json(await baseRates.save(request.params.id, request.body, adminActor(request.auth)))
    }))
    router.post(path + '/preview', asyncHandler(async (request, response) => {
      response.json(await baseRates.preview(request.params.id, request.body))
    }))
    router.patch(path + '/:configurationId', asyncHandler(async (request, response) => {
      const { id, configurationId } = request.params
      response.json(await baseRates.save(id, request.body, adminActor(request.auth), configurationId))
    }))
    router.patch(path + '/:configurationId/status', asyncHandler(async (request, response) => {
      const { id, configurationId } = request.params
      response.json(await baseRates.setStatus(id, configurationId, request.body, adminActor(request.auth)))
    }))
    router.get(path + '/:configurationId/history', asyncHandler(async (request, response) => {
      const { id, configurationId } = request.params
      response.json(await baseRates.history(id, configurationId, request.query))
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
