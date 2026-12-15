import { createHmac, timingSafeEqual } from 'node:crypto'
import { HttpError } from '../errors.js'

const issuer = 'shiphub'
const audience = 'shiphub-api'
const passwordChangeAudience = 'shiphub-seller-password-change'
const tokenLifetimeSeconds = 60 * 60
const passwordChangeLifetimeSeconds = 15 * 60

function getSecret(secret) {
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) {
    throw new HttpError(
      503,
      'AUTH_NOT_CONFIGURED',
      'Authentication is not configured.',
    )
  }
  return secret
}

export function ensureJwtSecret(secret) {
  return getSecret(secret)
}

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function signature(input, secret) {
  return createHmac('sha256', secret).update(input).digest('base64url')
}

export function createAccessToken(user, secret) {
  if (!['admin', 'seller'].includes(user.role)) {
    throw new HttpError(400, 'INVALID_ROLE', 'Only admin and seller accounts can sign in.')
  }
  if (user.role === 'seller' && typeof user.sellerId !== 'string') {
    throw new HttpError(400, 'INVALID_SELLER_ID', 'Seller accounts require a seller ID.')
  }
  return signToken(user, secret, audience, tokenLifetimeSeconds)
}

function signToken(user, secret, tokenAudience, lifetimeSeconds) {
  const signingSecret = getSecret(secret)
  const now = Math.floor(Date.now() / 1000)
  const header = encode({ alg: 'HS256', typ: 'JWT' })
  const payload = encode({
    iss: issuer,
    aud: tokenAudience,
    sub: String(user.id ?? user._id),
    ...(user.role === 'seller' ? {
      sellerId: user.sellerId,
      passwordVersion: user.passwordVersion,
    } : {}),
    role: user.role,
    iat: now,
    exp: now + lifetimeSeconds,
  })
  const content = `${header}.${payload}`
  return `${content}.${signature(content, signingSecret)}`
}

export function createSellerToken(user, secret) {
  return createAccessToken({ ...user, role: 'seller' }, secret)
}

export function verifyAccessToken(token, secret) {
  return verifyToken(token, secret, audience)
}

export function createPasswordChangeToken(user, secret) {
  return signToken(user, secret, passwordChangeAudience, passwordChangeLifetimeSeconds)
}

export function verifyPasswordChangeToken(token, secret) {
  const claims = verifyToken(token, secret, passwordChangeAudience)
  if (claims.role !== 'seller' || typeof claims.passwordVersion !== 'string') {
    throw new HttpError(401, 'UNAUTHORIZED', 'A valid password change session is required.')
  }
  return claims
}

function verifyToken(token, secret, tokenAudience) {
  const signingSecret = getSecret(secret)
  if (typeof token !== 'string' || token.length > 4096) {
    throw new HttpError(401, 'UNAUTHORIZED', 'A valid bearer token is required.')
  }

  const parts = token.split('.')
  if (parts.length !== 3) {
    throw new HttpError(401, 'UNAUTHORIZED', 'A valid bearer token is required.')
  }

  let header
  let payload
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    throw new HttpError(401, 'UNAUTHORIZED', 'A valid bearer token is required.')
  }
  const expected = Buffer.from(signature(`${parts[0]}.${parts[1]}`, signingSecret))
  const supplied = Buffer.from(parts[2])
  if (
    !header || !payload ||
    header.alg !== 'HS256' ||
    header.typ !== 'JWT' ||
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected) ||
    payload.iss !== issuer ||
    payload.aud !== tokenAudience ||
    !['admin', 'seller'].includes(payload.role) ||
    typeof payload.sub !== 'string' ||
    (payload.role === 'seller' && typeof payload.sellerId !== 'string') ||
    !Number.isInteger(payload.exp) ||
    payload.exp <= Math.floor(Date.now() / 1000)
  ) {
    throw new HttpError(401, 'UNAUTHORIZED', 'A valid bearer token is required.')
  }
  return payload
}

export function verifySellerToken(token, secret) {
  const payload = verifyAccessToken(token, secret)
  if (payload.role !== 'seller') {
    throw new HttpError(401, 'UNAUTHORIZED', 'A valid seller bearer token is required.')
  }
  return payload
}

export function bearerToken(authorization) {
  const match =
    typeof authorization === 'string'
      ? authorization.match(/^Bearer\s+([^\s]+)$/i)
      : null
  if (!match) {
    throw new HttpError(401, 'UNAUTHORIZED', 'A valid bearer token is required.')
  }
  return match[1]
}
