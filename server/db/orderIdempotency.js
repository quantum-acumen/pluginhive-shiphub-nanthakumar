import { isDeepStrictEqual } from 'node:util'
import { BulkJob } from '../models/BulkJob.js'
import { Order } from '../models/Order.js'

const globalIndexName = 'unique_idempotency_key'
const scopedKey = { idempotencyKey: 1, idempotencySellerId: 1 }
const scopedFilter = { idempotencyKey: { $type: 'string' } }
const unscopedOrders = {
  idempotencyKey: { $type: 'string' },
  idempotencySellerId: { $exists: false },
}

function importJobId(key) {
  return /^bulk\.([0-9a-f]{24})\.\d+$/i.exec(key)?.[1]
}

export async function findImportSeller(key) {
  const jobId = importJobId(key)
  if (!jobId) return undefined
  const job = await BulkJob.findOne({ _id: jobId, kind: 'import' }).select('sellerId').lean()
  return job?.sellerId
}

async function backfillScopes(orders) {
  const cursor = orders.find(unscopedOrders, {
    projection: { idempotencyKey: 1 },
    sort: { _id: 1 },
    batchSize: 250,
  })
  try {
    while (await cursor.hasNext()) {
      const batch = [await cursor.next()]
      while (batch.length < 250 && await cursor.hasNext()) batch.push(await cursor.next())

      const jobIds = [...new Set(batch.map(({ idempotencyKey }) => importJobId(idempotencyKey)).filter(Boolean))]
      const jobs = await BulkJob.find({ _id: { $in: jobIds }, kind: 'import' })
        .select('sellerId').lean()
      const sellersByJob = new Map(jobs.map(({ _id, sellerId }) => [String(_id), sellerId]))

      // Recheck the key and missing scope so the backfill can safely resume or run during preparation.
      await orders.bulkWrite(batch.map(({ _id, idempotencyKey }) => {
        const sellerId = sellersByJob.get(importJobId(idempotencyKey))
        return { updateOne: {
          filter: { _id, idempotencyKey, idempotencySellerId: { $exists: false } },
          update: [{ $set: { idempotencySellerId: sellerId ? { $literal: sellerId } : '$sellerId' } }],
        } }
      }))
    }
  } finally {
    await cursor.close()
  }
}

export async function ensureSellerIdempotencyIndex() {
  const orders = Order.collection
  async function hasScopedIndex() {
    try {
      return (await orders.indexes()).some((index) => index.unique === true && !index.sparse &&
        isDeepStrictEqual(Object.entries(index.key), Object.entries(scopedKey)) &&
        isDeepStrictEqual(index.partialFilterExpression, scopedFilter))
    } catch (error) {
      if (error.code === 26) return false // The collection has not been initialized.
      throw error
    }
  }

  // Earlier builds used one name for two definitions. Reuse a matching index regardless of its name.
  if (await hasScopedIndex()) return
  try {
    await orders.createIndex(scopedKey, {
      name: 'unique_idempotency_key_by_seller',
      unique: true,
      partialFilterExpression: scopedFilter,
    })
  } catch (error) {
    if (error.code !== 85 || !(await hasScopedIndex())) throw error
  }
}

export async function migrateOrderIdempotency({ finalize = false } = {}) {
  const orders = Order.collection
  await ensureSellerIdempotencyIndex()
  const indexes = await orders.indexes()
  const global = indexes.find(({ name }) => name === globalIndexName)
  if (global && (!global.unique || !global.sparse || global.key.idempotencyKey !== 1 ||
      Object.keys(global.key).length !== 1)) {
    throw new Error('Unexpected definition of the legacy order idempotency index.')
  }
  if (!global && !finalize) return
  await backfillScopes(orders)
  if (!finalize) return

  const invalid = await orders.findOne({
    idempotencyKey: { $type: 'string' },
    $or: [{ idempotencySellerId: { $not: { $type: 'string' } } }, { idempotencySellerId: '' }],
  }, { projection: { _id: 1 } })
  if (invalid) throw new Error('Some order idempotency keys have no valid seller scope.')
  if (global) {
    try {
      await orders.dropIndex(globalIndexName)
    } catch (error) {
      if (error.code !== 27) throw error // Another finalization already removed the legacy index.
    }
  }
}
