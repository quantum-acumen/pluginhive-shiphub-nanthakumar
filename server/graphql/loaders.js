import { legacyNumericSellerIdPattern, sellerUuidPattern } from '../utils/regex.js'

function createBatchLoader(batchLoad) {
  const cache = new Map()
  let pending = []

  function dispatch() {
    const batch = pending
    pending = []
    Promise.resolve()
      .then(() => batchLoad(batch.map(({ key }) => key)))
      .then((values) => {
        if (!Array.isArray(values) || values.length !== batch.length) {
          throw new Error('GraphQL batch loader returned an invalid result.')
        }
        batch.forEach(({ resolve }, index) => resolve(values[index]))
      })
      .catch((error) => batch.forEach(({ reject }) => reject(error)))
  }

  return {
    load(key) {
      const cacheKey = String(key)
      if (cache.has(cacheKey)) return cache.get(cacheKey)
      const promise = new Promise((resolve, reject) => {
        pending.push({ key: cacheKey, resolve, reject })
        if (pending.length === 1) queueMicrotask(dispatch)
      })
      cache.set(cacheKey, promise)
      return promise
    },
  }
}

async function getSellerAccountsByIds(userService, ids) {
  if (typeof userService?.getSellerStatuses === 'function') {
    const supported = ids.filter((id) => sellerUuidPattern.test(id) || legacyNumericSellerIdPattern.test(id))
    const rows = supported.length ? await userService.getSellerStatuses(supported) : []
    const byId = new Map(rows.map((row) => [String(row.sellerId), row]))
    return ids.map((id) => byId.get(id) ?? null)
  }
  return Promise.all(ids.map(async (id) => {
    const supportsAccounts =
      sellerUuidPattern.test(String(id)) || legacyNumericSellerIdPattern.test(String(id))
    if (!supportsAccounts || typeof userService?.getSellerAccount !== 'function') return null
    return userService.getSellerAccount(String(id))
  }))
}

async function getSellersByIds(referenceService, ids) {
  let sellers
  if (typeof referenceService.getSellersByIds === 'function') {
    sellers = await referenceService.getSellersByIds(ids)
  } else {
    sellers = await Promise.all(ids.map(async (id) => {
      try {
        return await referenceService.getSeller(id)
      } catch (error) {
        if (error?.status === 404) return null
        throw error
      }
    }))
  }
  const byId = new Map((sellers ?? []).filter(Boolean).map((seller) => [String(seller.id), {
    ...seller,
    createdAt: seller.createdAt instanceof Date ? seller.createdAt.toISOString() : seller.createdAt,
    updatedAt: seller.updatedAt instanceof Date ? seller.updatedAt.toISOString() : seller.updatedAt,
  }]))
  return ids.map((id) => byId.get(String(id)) ?? null)
}

// Loaders are request-scoped so seller records and cached promises cannot leak
// between authenticated requests.
export function createLoaders(referenceService, userService) {
  return {
    seller: createBatchLoader((ids) => getSellersByIds(referenceService, ids)),
    sellerAccount: createBatchLoader((ids) => getSellerAccountsByIds(userService, ids)),
  }
}
