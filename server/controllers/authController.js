import { asyncHandler } from './asyncHandler.js'

export function createAuthController(service) {
  return {
    register: asyncHandler(async (request, response) => {
      response.status(201).json(await service.registerSeller(request.body))
    }),
    login: asyncHandler(async (request, response) => {
      response.json(await service.login(request.body))
    }),
    currentUser: asyncHandler(async (request, response) => {
      response.json(await service.currentUser(request.get('Authorization')))
    }),
  }
}
