import {
  createHash,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto'
import { promisify } from 'node:util'
import mongoose from 'mongoose'
import bcrypt from 'bcryptjs'
import { HttpError, notFound } from '../errors.js'
import { userRepository } from '../repositories/userRepository.js'
import { emailPattern, sellerIdPattern } from '../utils/regex.js'

const scrypt = promisify(scryptCallback)

const legacyNumericSellerIdPattern = /^[1-9]\d*$/

function isSupportedSellerId(id) {
  return typeof id === 'string' &&
    (sellerIdPattern.test(id) || legacyNumericSellerIdPattern.test(id))
}
const editableFields = new Set(['name', 'email', 'password', 'isActive'])
const bcryptHashPattern = /^\$2[abxy]\$\d{2}\$[./A-Za-z0-9]{53}$/

function temporaryPasswordState() {
  return { mustChangePassword: true, passwordVersion: randomUUID() }
}

function toUserResponse(user) {
  return {
    id: String(user._id ?? user.id),
    name: user.name,
    email: user.email,
    role: user.role,
    sellerId: user.sellerId ?? null,
    isActive: user.isActive,
    isEmailVerified: user.isEmailVerified,
    lastLogin: user.lastLogin ? new Date(user.lastLogin).toISOString() : null,
    createdAt: new Date(user.createdAt).toISOString(),
    updatedAt: new Date(user.updatedAt).toISOString(),
  }
}

function validateInput(input, partial = false) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.')
  }

  const errors = []
  const unknownFields = Object.keys(input).filter(
    (field) => !editableFields.has(field),
  )
  if (unknownFields.length) {
    errors.push(`Unsupported fields: ${unknownFields.join(', ')}.`)
  }
  if (partial && Object.keys(input).length === 0) {
    errors.push('Provide at least one field to update.')
  }

  const output = {}
  if (!partial || Object.hasOwn(input, 'name')) {
    if (typeof input.name !== 'string' || !input.name.trim()) {
      errors.push('name must be a non-empty string.')
    } else if (input.name.trim().length > 120) {
      errors.push('name must be 120 characters or fewer.')
    } else {
      output.name = input.name.trim()
    }
  }

  if (!partial || Object.hasOwn(input, 'email')) {
    if (
      typeof input.email !== 'string' ||
      input.email.length > 254 ||
      !emailPattern.test(input.email.trim())
    ) {
      errors.push('email must be a valid email address.')
    } else {
      output.email = input.email.trim().toLowerCase()
    }
  }

  if (!partial || Object.hasOwn(input, 'password')) {
    if (
      typeof input.password !== 'string' ||
      input.password.length < 8 ||
      input.password.length > 128
    ) {
      errors.push('password must be between 8 and 128 characters.')
    } else {
      output.password = input.password
    }
  }

  if (partial && Object.hasOwn(input, 'isActive')) {
    if (typeof input.isActive !== 'boolean') {
      errors.push('isActive must be a boolean.')
    } else {
      output.isActive = input.isActive
    }
  }

  if (errors.length) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'User details are invalid.', errors)
  }
  return output
}

export async function hashUserPassword(password) {
  const bcryptInput = createHash('sha256')
    .update('shiphub-password\0')
    .update(password)
    .digest('hex')
  return bcrypt.hash(bcryptInput, 12)
}

export async function verifyUserPassword(password, encodedHash) {
  if (typeof encodedHash !== 'string') return false
  if (bcryptHashPattern.test(encodedHash)) {
    const bcryptInput = createHash('sha256')
      .update('shiphub-password\0')
      .update(password)
      .digest('hex')
    return (
      (await bcrypt.compare(bcryptInput, encodedHash)) ||
      bcrypt.compare(password, encodedHash)
    )
  }
  const [algorithm, salt, expectedHex] = encodedHash.split('$')
  if (algorithm !== 'scrypt' || !salt || !/^[\da-f]{128}$/i.test(expectedHex ?? '')) {
    return false
  }
  const actual = await scrypt(password, salt, 64)
  const expected = Buffer.from(expectedHex, 'hex')
  return timingSafeEqual(actual, expected)
}

function validateId(id) {
  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new HttpError(400, 'INVALID_USER_ID', 'User ID must be a valid identifier.')
  }
}

function handleDuplicateEmail(error) {
  if (error?.code === 11000 || error?.code === '23505') {
    throw new HttpError(
      409,
      'DUPLICATE_USER',
      'A user with this email address already exists.',
    )
  }
  throw error
}

export function createUserService(repository = userRepository) {
  return {
    async listUsers(query = {}) {
      const page = query.page === undefined ? 1 : Number(query.page)
      const pageSize = query.pageSize === undefined ? 10 : Number(query.pageSize)
      if (!Number.isInteger(page) || page < 1) {
        throw new HttpError(400, 'INVALID_PAGINATION', 'page must be a positive integer.')
      }
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
        throw new HttpError(
          400,
          'INVALID_PAGINATION',
          'pageSize must be an integer between 1 and 100.',
        )
      }

      const { users, totalRecords } = await repository.listPage(
        (page - 1) * pageSize,
        pageSize,
      )
      return {
        data: users.map(toUserResponse),
        pagination: {
          page,
          pageSize,
          totalRecords,
          totalPages: Math.ceil(totalRecords / pageSize),
        },
      }
    },
    async getUser(id) {
      validateId(id)
      const user = await repository.findById(id)
      if (!user) throw notFound('User')
      return toUserResponse(user)
    },
    async createUser(input) {
      const data = validateInput(input)
      data.password = await hashUserPassword(data.password)
      try {
        return toUserResponse(await repository.create(data))
      } catch (error) {
        handleDuplicateEmail(error)
      }
    },
    async ensureAdminAccount(input) {
      const data = validateInput(input)
      const existing = await repository.findCredentialsByEmail(data.email)
      if (existing && existing.role !== 'admin') {
        throw new Error('ADMIN_EMAIL already belongs to a non-admin account.')
      }

      const passwordMatches = existing
        ? await verifyUserPassword(data.password, existing.password)
        : false
      const needsPasswordUpgrade =
        existing && !bcryptHashPattern.test(existing.password ?? '')
      if (
        existing &&
        passwordMatches &&
        !needsPasswordUpgrade &&
        existing.isActive &&
        existing.name === data.name &&
        !existing.sellerId
      ) {
        return toUserResponse(existing)
      }

      const changes = {
        name: data.name,
        email: data.email,
        password: await hashUserPassword(data.password),
        passwordVersion: passwordMatches && existing.isActive ? existing.passwordVersion : randomUUID(),
        role: 'admin',
        sellerId: null,
        isActive: true,
      }
      if (existing) {
        const updated = await repository.update(
          String(existing._id ?? existing.id),
          changes,
        )
        if (!updated) throw new Error('Configured Admin account could not be updated.')
        return toUserResponse(updated)
      }

      try {
        return toUserResponse(await repository.create(changes))
      } catch (error) {
        handleDuplicateEmail(error)
      }
    },
    async updateUser(id, input) {
      validateId(id)
      const changes = validateInput(input, true)
      if (changes.password) {
        const existing = await repository.findById(id)
        if (!existing) throw notFound('User')
        changes.password = await hashUserPassword(changes.password)
        if (existing.role === 'seller') Object.assign(changes, temporaryPasswordState())
        else changes.passwordVersion = randomUUID()
      }
      if (changes.isActive === false && !changes.passwordVersion) changes.passwordVersion = randomUUID()
      let user
      try {
        user = await repository.update(id, changes)
      } catch (error) {
        handleDuplicateEmail(error)
      }
      if (!user) throw notFound('User')
      return toUserResponse(user)
    },
    async createSellerUser(input, sellerId) {
      if (!isSupportedSellerId(sellerId)) {
        throw new HttpError(400, 'INVALID_SELLER_ID', 'Seller ID must be a UUID or positive integer.')
      }
      const data = validateInput(input)
      data.password = await hashUserPassword(data.password)
      const passwordState = temporaryPasswordState()
      try {
        const user = await repository.create({ ...data, sellerId, role: 'seller', ...passwordState })
        return { ...toUserResponse(user), ...passwordState }
      } catch (error) {
        handleDuplicateEmail(error)
      }
    },
    getSellerStatuses: (ids) => repository.findSellerStatuses(ids),
    async getSellerAccount(sellerId) {
      if (!isSupportedSellerId(sellerId)) {
        throw new HttpError(400, 'INVALID_SELLER_ID', 'Seller ID must be a UUID or positive integer.')
      }
      const user = await repository.findBySellerId(sellerId)
      return user?.role === 'seller' ? toUserResponse(user) : null
    },
    async updateSellerAccount(sellerId, input) {
      if (!isSupportedSellerId(sellerId)) {
        throw new HttpError(400, 'INVALID_SELLER_ID', 'Seller ID must be a UUID or positive integer.')
      }
      const user = await repository.findBySellerId(sellerId)
      if (!user || user.role !== 'seller') return null
      const changes = validateInput(input, true)
      if (changes.password) {
        changes.password = await hashUserPassword(changes.password)
        Object.assign(changes, temporaryPasswordState())
      }
      if (changes.isActive === false && !changes.passwordVersion) changes.passwordVersion = randomUUID()
      try {
        const updated = await repository.update(
          String(user._id ?? user.id),
          changes,
        )
        return updated ? toUserResponse(updated) : null
      } catch (error) {
        handleDuplicateEmail(error)
      }
    },
    async setSellerActive(sellerId, isActive) {
      if (!isSupportedSellerId(sellerId) || typeof isActive !== 'boolean') {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'Seller account status is invalid.',
        )
      }
      const user = await repository.findBySellerId(sellerId)
      if (!user || user.role !== 'seller') throw notFound('Seller account')
      const updated = await repository.update(
        String(user._id ?? user.id),
        { isActive, ...(!isActive ? { passwordVersion: randomUUID() } : {}) },
      )
      if (!updated) throw notFound('Seller account')
      return toUserResponse(updated)
    },
    async deleteUser(id) {
      validateId(id)
      const user = await repository.delete(id)
      if (!user) throw notFound('User')
      return true
    },
  }
}
