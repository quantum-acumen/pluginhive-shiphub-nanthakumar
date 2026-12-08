import { HttpError, notFound } from '../errors.js'

const referenceIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const legacyNumericIdPattern = /^[1-9]\d*$/
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function assertObject(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.')
  }
}

function validateId(id) {
  if (
    typeof id !== 'string' ||
    (!referenceIdPattern.test(id) && !legacyNumericIdPattern.test(id))
  ) {
    throw new HttpError(400, 'INVALID_ID', 'ID must be a UUID or positive integer.')
  }
}

function validateFields(input, kind, partial = false) {
  assertObject(input)
  const allowed =
    kind === 'seller'
      ? ['name', 'email', 'address', 'carrierId']
      : ['name', 'contactEmail', 'phone']
  const unknown = Object.keys(input).filter((key) => !allowed.includes(key))
  if (unknown.length) {
    throw new HttpError(
      400,
      'UNKNOWN_FIELDS',
      `Unsupported field: ${unknown.join(', ')}.`,
    )
  }
  if (partial && Object.keys(input).length === 0) {
    throw new HttpError(400, 'EMPTY_UPDATE', 'Provide at least one field to update.')
  }

  const output = {}
  const errors = []
  for (const field of allowed) {
    if (!Object.hasOwn(input, field)) {
      if (!partial && (field === 'name' || (kind === 'seller' && field === 'email'))) {
        errors.push(`${field} is required.`)
      }
      continue
    }

    const value = input[field]
    if (field === 'name') {
      if (typeof value !== 'string' || !value.trim() || value.trim().length > 120) {
        errors.push('name must be a non-empty string of at most 120 characters.')
      } else {
        output.name = value.trim()
      }
    } else if (field === 'email' || field === 'contactEmail') {
      if (value === null && field === 'contactEmail') {
        output.contactEmail = null
      } else if (
        typeof value !== 'string' ||
        value.length > 254 ||
        !emailPattern.test(value.trim())
      ) {
        errors.push(`${field} must be a valid email address.`)
      } else {
        output[field] = value.trim().toLowerCase()
      }
    } else if (field === 'address' || field === 'phone') {
      if (value !== null && typeof value !== 'string') {
        errors.push(`${field} must be a string or null.`)
      } else if (typeof value === 'string' && value.length > 500) {
        errors.push(`${field} must be 500 characters or fewer.`)
      } else {
        output[field] = typeof value === 'string' ? value.trim() : null
      }
    } else if (field === 'carrierId') {
      if (value === null) {
        output.carrierId = null
      } else if (
        typeof value !== 'string' ||
        (!referenceIdPattern.test(value) && !legacyNumericIdPattern.test(value))
      ) {
        errors.push('carrierId must be a UUID, positive integer, or null.')
      } else {
        output.carrierId = value
      }
    }
  }

  if (errors.length) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Reference data is invalid.', errors)
  }
  return output
}

export function createReferenceService(repository) {
  return {
    listSellers: () => repository.listSellers(),
    async getSeller(id) {
      validateId(id)
      const seller = await repository.getSeller(id)
      if (!seller) throw notFound('Seller')
      return seller
    },
    async createSeller(input) {
      return repository.createSeller(validateFields(input, 'seller'))
    },
    async updateSeller(id, input) {
      validateId(id)
      const changes = validateFields(input, 'seller', true)
      const seller = await repository.updateSeller(id, changes)
      if (!seller) throw notFound('Seller')
      return seller
    },
    async deleteSeller(id) {
      validateId(id)
      if (!(await repository.deleteSeller(id))) throw notFound('Seller')
    },
    listCarriers: () => repository.listCarriers(),
    async getCarrier(id) {
      validateId(id)
      const carrier = await repository.getCarrier(id)
      if (!carrier) throw notFound('Carrier')
      return carrier
    },
    async createCarrier(input) {
      return repository.createCarrier(validateFields(input, 'carrier'))
    },
    async updateCarrier(id, input) {
      validateId(id)
      const changes = validateFields(input, 'carrier', true)
      const carrier = await repository.updateCarrier(id, changes)
      if (!carrier) throw notFound('Carrier')
      return carrier
    },
    async deleteCarrier(id) {
      validateId(id)
      if (!(await repository.deleteCarrier(id))) throw notFound('Carrier')
    },
  }
}
