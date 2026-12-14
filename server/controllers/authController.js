import { asyncHandler } from './asyncHandler.js'

export function createAuthController(service, loginCredentials) {
  return {
    register: asyncHandler(async (request, response) => {
      response.status(201).json(await service.registerSeller(request.body))
    }),
    login: asyncHandler(async (request, response) => {
      response.json(await service.login(await loginCredentials.decrypt(request.body)))
    }),
    currentUser: asyncHandler(async (request, response) => {
      response.json(await service.currentUser(request.get('Authorization')))
    }),
  }
}
