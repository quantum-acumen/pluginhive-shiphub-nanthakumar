import { randomUUID } from 'node:crypto'
import { HttpError } from '../errors.js'
import {
  bearerToken,
  createAccessToken,
  createPasswordChangeToken,
  ensureJwtSecret,
  verifyAccessToken,
  verifyPasswordChangeToken,
} from '../utils/jwt.js'
import { userRepository } from '../repositories/userRepository.js'
import { hashUserPassword, verifyUserPassword } from './userService.js'
import { logger } from '../logger.js'
import { emailPattern } from '../utils/regex.js'
import { invalidCredentials, userResponse } from '../utils/commons.js'

const weakPasswords = new Set([
  '123456789012345', '1234567890123456', '12345678901234567890',
  'passwordpassword', 'password123456789', 'qwertyuiopasdfgh', 'letmeinletmeinletmein',
])

function invalidPasswordChangeSession() {
  return new HttpError(401, 'UNAUTHORIZED', 'Sign in again to set a new password.')
}

function validateNewPassword({ password, confirmation }, email) {
  if (typeof password !== 'string' || password.length > 128 || [...password.trim()].length < 15) {
    throw new HttpError(400, 'WEAK_PASSWORD', 'Use a password with at least 15 characters and at most 128.')
  }
  const normalized = password.trim().toLowerCase()
  if (weakPasswords.has(normalized) || /^(.)\1+$/su.test(normalized) || normalized === email) {
    throw new HttpError(400, 'WEAK_PASSWORD', 'Choose a less predictable password.')
  }
  if (password !== confirmation) {
    throw new HttpError(400, 'PASSWORD_MISMATCH', 'The passwords do not match.')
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



export function createAuthService({
  userService,
  referenceService,
  users = userRepository,
  secret,
}) {
  function sessionResponse(user) {
    const account = userResponse(user)
    const identity = { ...account, passwordVersion: user.passwordVersion }
    if (user.role === 'seller' && user.mustChangePassword === true) {
      return { user: account, passwordChangeToken: createPasswordChangeToken(identity, secret) }
    }
    return { user: account, token: createAccessToken(identity, secret) }
  }

  async function requireLinkedSeller(sellerId, failure) {
    if (!sellerId) throw failure()
    try {
      if (!(await referenceService.getSeller(sellerId))) throw failure()
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) throw failure()
      throw error
    }
  }

  async function authenticate(authorization, { includeExpiry = false } = {}) {
    // Order Step 06 -> Verify the bearer JWT and check the current MongoDB account, role and linked seller before admitting the request.
    const claims = verifyAccessToken(bearerToken(authorization), secret)
    // Order Failure -> Reject a disabled account or claims that no longer match the stored identity.
    const user = await users.findById(claims.sub)
    if (
      !user ||
      !user.isActive ||
      !['admin', 'seller'].includes(user.role) ||
      user.role !== claims.role ||
      (user.role === 'seller' &&
        (user.mustChangePassword === true || user.passwordVersion !== claims.passwordVersion ||
          user.sellerId !== claims.sellerId)) ||
      (user.role === 'admin' && user.sellerId)
    ) {
      throw new HttpError(401, 'UNAUTHORIZED', 'A valid bearer token is required.')
    }
    if (user.role === 'seller') {
      await requireLinkedSeller(user.sellerId, () =>
        new HttpError(401, 'UNAUTHORIZED', 'A valid seller bearer token is required.'))
    }
    return {
      userId: String(user._id ?? user.id),
      sellerId: user.sellerId,
      role: user.role,
      ...(includeExpiry ? { expiresAt: claims.exp * 1000 } : {}),
    }
  }

  return {
    async registerSeller(input, { carrierIds, businessCategories, otherBusinessCategory, actor } = {}) {
      ensureJwtSecret(secret)
      const data = validateRegistration(input)
      if (await users.findByEmail(data.email)) {
        throw new HttpError(409, 'DUPLICATE_USER', 'An account with this email already exists.')
      }

      const profile = { name: data.name, email: data.email, address: data.address }
      if (carrierIds !== undefined) profile.carrierIds = carrierIds
      if (businessCategories !== undefined) profile.businessCategories = businessCategories
      if (otherBusinessCategory !== undefined) profile.otherBusinessCategory = otherBusinessCategory
      const seller = actor ? await referenceService.createSeller(profile, actor) : await referenceService.createSeller(profile)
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

      return sessionResponse(user)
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
        await requireLinkedSeller(user.sellerId, invalidCredentials)
      }
      const userId = String(user._id ?? user.id)
      const changes = { lastLogin: new Date() }
      if (!user.password.startsWith('$2')) {
        changes.password = await hashUserPassword(input.password)
        const updated = await users.updateCredentials(
          userId,
          { password: user.password, role: user.role },
          changes,
        )
        if (!updated) throw invalidCredentials()
        return sessionResponse(updated)
      }
      if (users.update) {
        await users.update(userId, changes)
      }
      return sessionResponse(user)
    },
    async changeSellerPassword(token, input) {
      const claims = verifyPasswordChangeToken(token, secret)
      const user = await users.findCredentialsById(claims.sub)
      if (
        !user || !user.isActive || user.role !== 'seller' ||
        user.sellerId !== claims.sellerId || user.mustChangePassword !== true ||
        user.passwordVersion !== claims.passwordVersion
      ) {
        throw invalidPasswordChangeSession()
      }
      await requireLinkedSeller(user.sellerId, invalidPasswordChangeSession)
      validateNewPassword(input, user.email)
      if (await verifyUserPassword(input.password, user.password)) {
        throw new HttpError(400, 'PASSWORD_UNCHANGED', 'Choose a password different from your temporary password.')
      }
      const updated = await users.updateCredentials(claims.sub, {
        role: 'seller',
        sellerId: user.sellerId,
        mustChangePassword: true,
        passwordVersion: claims.passwordVersion,
        password: user.password,
      }, {
        password: await hashUserPassword(input.password),
        mustChangePassword: false,
        passwordVersion: randomUUID(),
      })
      if (!updated) throw invalidPasswordChangeSession()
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
