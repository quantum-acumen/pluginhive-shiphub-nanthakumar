import { setTimeout as delay } from 'node:timers/promises'
import { OrderStatusView } from '../models/OrderStatusView.js'
import { setOldestSearchEvent } from '../../observability/metrics.js'
import { logger } from '../logger.js'

const pending = { searchPending: { $in: [true, null] }, orderRevision: { $exists: true } }
const batchSize = 50

export function startOrderSearchProjection(searchIndex, { delayMs = 0, pollMs = 250 } = {}) {
  const abort = new AbortController()
  const pause = (ms) => delay(ms, undefined, { signal: abort.signal, ref: false })
  let generation
  let nextIndexCheck = 0

  const running = (async () => {
    while (!abort.signal.aborted) {
      try {
        const records = await OrderStatusView.find(pending)
          .select('searchChangedAt createdAt orderRevision orderNumber sellerId orderStatus customerName productName deleted')
          .sort({ searchChangedAt: 1, _id: 1 })
          .limit(batchSize)
          .lean()
        const first = records[0]
        setOldestSearchEvent(first ? (first.searchChangedAt ?? first.createdAt ?? new Date()) : null)
        if (Date.now() >= nextIndexCheck) {
          const current = await searchIndex.ensureIndex()
          if (generation !== current) {
            // A recreated index needs every current order and deletion replayed.
            await OrderStatusView.updateMany(
              { searchPending: false, searchIndexGeneration: { $ne: current } },
              { $set: { searchPending: true } },
            )
            generation = current
          }
          nextIndexCheck = Date.now() + 5000
        }
        if (records.length) {
          if (delayMs) await pause(delayMs)
          // Order Step 16B.3 -> Index pending view revisions in OpenSearch and acknowledge successful writes after refresh.
          const statuses = await searchIndex.writeBatch(records)
          const updates = records.flatMap((record, i) => statuses[i] === 200 || statuses[i] === 201
            ? [{ updateOne: {
                filter: { _id: record._id, orderRevision: record.orderRevision },
                update: { $set: { searchPending: false, searchIndexGeneration: generation } },
              } }]
            : [])
          if (updates.length) await OrderStatusView.bulkWrite(updates)
          if (updates.length !== records.length) throw new Error('Some order documents need to be retried.')
        }
      } catch (error) {
        generation = undefined
        nextIndexCheck = 0
        if (!abort.signal.aborted) logger.warn('Order search indexing will retry', { code: error.status ?? error.name })
      }
      if (!abort.signal.aborted) await pause(generation ? pollMs : 1000).catch(() => {})
    }
  })()

  return async () => {
    abort.abort()
    await running
    setOldestSearchEvent(null)
  }
}
