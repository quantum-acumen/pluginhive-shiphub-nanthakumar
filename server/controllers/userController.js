import { asyncHandler } from './asyncHandler.js'

export function createUserController(service) {
  return {
    list: asyncHandler(async (request, response) => {
      response.json(await service.listUsers(request.query))
    }),
    get: asyncHandler(async (request, response) => {
      response.json(await service.getUser(request.params.id))
    }),
    create: asyncHandler(async (request, response) => {
      response.status(201).json(await service.createUser(request.body))
    }),
    update: asyncHandler(async (request, response) => {
      response.json(
        await service.updateUser(request.params.id, request.body),
      )
    }),
    remove: asyncHandler(async (request, response) => {
      await service.deleteUser(request.params.id)
      response.status(204).end()
    }),
  }
}
