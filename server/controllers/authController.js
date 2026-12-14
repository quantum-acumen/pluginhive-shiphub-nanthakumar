import { asyncHandler } from './asyncHandler.js'
import { bearerToken } from '../utils/jwt.js'

export function createAuthController(service, loginCredentials) {
  return {
    register: asyncHandler(async (request, response) => {
      response.status(201).json(await service.registerSeller(request.body))
    }),
    login: asyncHandler(async (request, response) => {
      response.json(await service.login(await loginCredentials.decrypt(request.body)))
    }),
    changePassword: asyncHandler(async (request, response) => {
      const token = bearerToken(request.get('Authorization'))
      const passwords = await loginCredentials.decryptPasswordChange(request.body, token)
      await service.changeSellerPassword(token, passwords)
      response.status(204).end()
    }),
    currentUser: asyncHandler(async (request, response) => {
      response.json(await service.currentUser(request.get('Authorization')))
    }),
  }
}
