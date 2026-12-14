import { adminActor } from '../middleware/adminAuth.js'
import { asyncHandler } from './asyncHandler.js'

export function createReferenceController(service, resource) {
  const methods = {
    sellers: {
      list: 'listSellers',
      get: 'getSeller',
      create: 'createSeller',
      update: 'updateSeller',
      remove: 'deleteSeller',
    },
    carriers: {
      list: 'listCarriers',
      get: 'getCarrier',
      create: 'createCarrier',
      update: 'updateCarrier',
      remove: 'deleteCarrier',
    },
  }[resource]

  return {
    list: asyncHandler(async (_request, response) => {
      response.json({ data: await service[methods.list]() })
    }),
    get: asyncHandler(async (request, response) => {
      response.json(await service[methods.get](request.params.id))
    }),
    create: asyncHandler(async (request, response) => {
      response.status(201).json(await service[methods.create](request.body, adminActor(request.auth)))
    }),
    update: asyncHandler(async (request, response) => {
      response.json(
        await service[methods.update](request.params.id, request.body, adminActor(request.auth)),
      )
    }),
    remove: asyncHandler(async (request, response) => {
      await service[methods.remove](request.params.id, adminActor(request.auth))
      response.status(204).end()
    }),
  }
}
