import { HttpError } from '../errors.js'
import {
  bearerToken,
  createAccessToken,
  createSellerToken,
  ensureJwtSecret,
  verifyAccessToken,
} from '../utils/jwt.js'
import { userRepository } from '../repositories/userRepository.js'
import { hashUserPassword, verifyUserPassword } from './userService.js'
import { logger } from '../logger.js'

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function userResponse(user) {
  return {
    id: String(user._id ?? user.id),
    name: user.name,
    email: user.email,
    role: user.role,
    sellerId: user.sellerId ?? null,
  }
}

function validateRegistration(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.')
  }
  const allowedFields = new Set(['name', 'email', 'password', 'address'])
  const unknownFields = Object.keys(input).filter((field) => !allowedFields.has(field))
  const errors = []
  if (unknownFields.length) errors.push(`Unsupported fields: ${unknownFields.join(', ')}.`)
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 120) {
    errors.push('name must be a non-empty string of at most 120 characters.')
  }
  if (
    typeof input.email !== 'string' ||
    input.email.length > 254 ||
    !emailPattern.test(input.email.trim())
  ) {
    errors.push('email must be a valid email address.')
  }
  if (
    typeof input.password !== 'string' ||
    input.password.length < 8 ||
    input.password.length > 128
  ) {
    errors.push('password must be between 8 and 128 characters.')
  }
  if (
    input.address !== undefined &&
    input.address !== null &&
    (typeof input.address !== 'string' || input.address.length > 500)
  ) {
    errors.push('address must be a string of at most 500 characters or null.')
  }
  if (errors.length) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Seller registration details are invalid.', errors)
  }
  return {
    name: input.name.trim(),
    email: input.email.trim().toLowerCase(),
    password: input.password,
    address: typeof input.address === 'string' ? input.address.trim() : null,
  }
}

function invalidCredentials() {
  return new HttpError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.')
}

export function createAuthService({
  userService,
  referenceService,
  users = userRepository,
  secret,
}) {
  async function authenticate(authorization) {
    const claims = verifyAccessToken(bearerToken(authorization), secret)
    const user = await users.findById(claims.sub)
    if (
      !user ||
      !user.isActive ||
      !['admin', 'seller'].includes(user.role) ||
      user.role !== claims.role ||
      (user.role === 'seller' &&
        (!user.sellerId || user.sellerId !== claims.sellerId)) ||
      (user.role === 'admin' && user.sellerId)
    ) {
      throw new HttpError(401, 'UNAUTHORIZED', 'A valid bearer token is required.')
    }
    if (user.role === 'seller') {
      try {
        const seller = await referenceService.getSeller(user.sellerId)
        if (!seller) {
          throw new HttpError(401, 'UNAUTHORIZED', 'A valid seller bearer token is required.')
        }
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) {
          throw new HttpError(401, 'UNAUTHORIZED', 'A valid seller bearer token is required.')
        }
        throw error
      }
    }
    return {
      userId: String(user._id ?? user.id),
      sellerId: user.sellerId,
      role: user.role,
    }
  }

  return {
    async registerSeller(input) {
      ensureJwtSecret(secret)
      const data = validateRegistration(input)
      if (await users.findByEmail(data.email)) {
        throw new HttpError(409, 'DUPLICATE_USER', 'An account with this email already exists.')
      }

      const seller = await referenceService.createSeller({
        name: data.name,
        email: data.email,
        address: data.address,
      })
      let user
      try {
        user = await userService.createSellerUser(
          { name: data.name, email: data.email, password: data.password },
          seller.id,
        )
      } catch (error) {
        try {
          await referenceService.deleteSeller(seller.id)
        } catch (rollbackError) {
          logger.error('Seller registration rollback failed:', rollbackError)
        }
        throw error
      }

      const account = { ...user, sellerId: seller.id }
      return { user: account, token: createSellerToken(account, secret) }
    },
    async login(input) {
      ensureJwtSecret(secret)
      if (
        input === null ||
        typeof input !== 'object' ||
        typeof input.email !== 'string' ||
        typeof input.password !== 'string' ||
        input.password.length < 8 ||
        input.password.length > 128
      ) {
        throw invalidCredentials()
      }
      const email = input.email.trim().toLowerCase()
      const user = emailPattern.test(email)
        ? await users.findCredentialsByEmail(email)
        : null
      if (
        !user ||
        !['admin', 'seller'].includes(user.role) ||
        !user.isActive ||
        !(await verifyUserPassword(input.password, user.password))
      ) {
        throw invalidCredentials()
      }
      if (user.role === 'seller') {
        if (!user.sellerId) throw invalidCredentials()
        try {
          if (!(await referenceService.getSeller(user.sellerId))) {
            throw invalidCredentials()
          }
        } catch (error) {
          if (error instanceof HttpError && error.status === 404) {
            throw invalidCredentials()
          }
          throw error
        }
      }
      const changes = { lastLogin: new Date() }
      if (!user.password.startsWith('$2')) {
        changes.password = await hashUserPassword(input.password)
      }
      if (users.update) {
        await users.update(String(user._id ?? user.id), changes)
      }
      const account = userResponse(user)
      return { user: account, token: createAccessToken(account, secret) }
    },
    authenticate,
    async currentUser(authorization) {
      const auth = await authenticate(authorization)
      const user = await users.findById(auth.userId)
      if (!user) {
        throw new HttpError(401, 'UNAUTHORIZED', 'A valid bearer token is required.')
      }
      return userResponse(user)
    },
  }
}
