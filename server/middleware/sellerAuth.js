import { asyncHandler } from '../controllers/asyncHandler.js'

export function createSellerAuth(authService) {
  return asyncHandler(async (request, _response, next) => {
    request.auth = await authService.authenticate(request.get('Authorization'))
    next()
  })
}
