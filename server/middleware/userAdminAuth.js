import { createHash, timingSafeEqual } from 'node:crypto'
import { HttpError } from '../errors.js'

export function requireUserAdmin(authorization, expectedKey = process.env.USER_ADMIN_API_KEY) {
  if (!expectedKey) {
    throw new HttpError(
      503,
      'USER_ADMIN_AUTH_NOT_CONFIGURED',
      'User administration is not configured.',
    )
  }

  const match = typeof authorization === 'string'
    ? authorization.match(/^Bearer\s+(.+)$/i)
    : null
  const providedKey = match?.[1] ?? ''
  const providedDigest = createHash('sha256').update(providedKey).digest()
  const expectedDigest = createHash('sha256').update(expectedKey).digest()

  if (!timingSafeEqual(providedDigest, expectedDigest)) {
    throw new HttpError(
      401,
      'UNAUTHORIZED',
      'A valid user-admin bearer token is required.',
    )
  }
}

export function userAdminAuth(request, _response, next) {
  try {
    requireUserAdmin(request.get('Authorization'))
    next()
  } catch (error) {
    next(error)
  }
}
