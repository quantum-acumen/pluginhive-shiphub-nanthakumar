import { asyncHandler } from '../controllers/asyncHandler.js'

export function createSellerAuth(authService) {
  return asyncHandler(async (request, _response, next) => {
    // Order Step 05B.1 -> Attach the authenticated identity before the REST controller reads its seller scope.
    request.auth = await authService.authenticate(request.get('Authorization'))
    next()
  })
}
