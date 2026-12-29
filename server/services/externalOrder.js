import { HttpError } from '../errors.js'

function externalIdentifier(value, field) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:/-]{1,120}$/.test(value)) {
    throw new HttpError(400, 'INVALID_EXTERNAL_IDENTIFIER', `${field} must be an identifier of 1–120 characters.`)
  }
  return value
}

export function externalOrder(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'INVALID_REQUEST', 'Order must be an object.')
  const { externalOrderId, externalStoreId = 'default', source = 'generic', ...order } = input
  return {
    order, metadata: {
      source: 'external',
      integration: {
        externalOrderId: externalIdentifier(externalOrderId, 'externalOrderId'),
        storeId: externalIdentifier(externalStoreId, 'externalStoreId'),
        platform: externalIdentifier(source, 'source').toLowerCase(),
      },
    },
  }
}
