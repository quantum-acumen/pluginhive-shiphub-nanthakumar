import { asyncHandler } from '../controllers/asyncHandler.js'
import { HttpError } from '../errors.js'
import { requireUserAdmin } from './userAdminAuth.js'

export async function authenticateAdmin(
  authorization,
  authService,
  userAdminApiKey,
) {
  if (userAdminApiKey) {
    try {
      requireUserAdmin(authorization, userAdminApiKey)
      return { role: 'admin', userId: null, viaApiKey: true }
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 401) throw error
    }
  }

  const auth = await authService.authenticate(authorization)
  if (auth.role !== 'admin') {
    throw new HttpError(403, 'FORBIDDEN', 'Admin access is required.')
  }
  return auth
}

export function adminActor(auth) {
  return auth?.viaApiKey ? 'admin-api-key' : auth?.userId
}

export function createAdminAuth(authService, userAdminApiKey) {
  return asyncHandler(async (request, _response, next) => {
    request.auth = await authenticateAdmin(
      request.get('Authorization'),
      authService,
      userAdminApiKey,
    )
    next()
  })
}
