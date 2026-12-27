import { setTimeout as delay } from 'node:timers/promises'
import { context } from '@opentelemetry/api'
import { Order } from '../models/Order.js'
import { Shipment } from '../models/Shipment.js'
import { OrderStatusView } from '../models/OrderStatusView.js'
import { withDashboardEvent } from '../db/dashboardEvents.js'
import { logger } from '../logger.js'
import { setOldestProjectionEvent } from '../../observability/metrics.js'
import { extractTrace, startSpan } from '../../observability/tracing.js'

const pending = { dashboardPending: { $in: [true, null] } }
const eventFields = 'dashboardRevision dashboardChangedAt dashboardEvent dashboardTrace updatedAt createdAt'
const batchSize = 50
const abandonedHoldMs = 30_000
const sources = {
  order: { model: Order, fields: 'sellerId orderNumber customerName productName source shipmentType origin destination shipmentDate estimatedDelivery status dashboardDeleted' },
  shipment: { model: Shipment, fields: 'orderId status carrierCode carrierName trackingNumber' },
}

function changedAt(record) {
  return record.dashboardChangedAt ?? record.updatedAt ?? record.createdAt ?? new Date()
}

function orderFields(record) {
  const { sellerId, orderNumber, customerName, origin, destination, shipmentDate, estimatedDelivery, status, createdAt } = record
  const searchChange = { searchPending: true, searchChangedAt: changedAt(record) }
  if (record.dashboardDeleted) return { ...searchChange, sellerId: null, productName: null, deleted: true }
  return {
    ...searchChange,
    sellerId, deleted: false, orderNumber, customerName, productName: record.productName ?? null,
    source: record.source ?? 'manual', shipmentType: record.shipmentType ?? null, origin, destination, shipmentDate, estimatedDelivery, orderStatus: status, createdAt,
  }
}

export async function applyDashboardEvent(source, record) {
  const isOrder = source === 'order'
  const orderId = isOrder ? record._id : record.orderId
  const versionField = isOrder ? 'orderRevision' : 'shipmentRevision'
  const revision = record.dashboardRevision ?? 0
  const fields = isOrder ? orderFields(record) : {
    shipmentStatus: record.status,
    carrierCode: record.carrierCode,
    carrierName: record.carrierName,
    trackingNumber: record.trackingNumber,
  }
  const patch = { ...fields, [versionField]: revision }
  // Order Step 16B.1 -> Apply only a newer source revision so replaying an old dashboard change cannot overwrite newer state.
  const update = [{
    $replaceWith: {
      $cond: [
        { $lt: [{ $ifNull: [`$${versionField}`, -1] }, revision] },
        { $mergeObjects: ['$$ROOT', { $literal: patch }] },
        '$$ROOT',
      ],
    },
  }]
  if (isOrder) {
    update.push({
      $set: {
        ownershipHoldAt: {
          $cond: [
            { $gte: ['$orderRevision', { $ifNull: ['$minimumOrderRevision', 0] }] },
            '$$REMOVE',
            '$ownershipHoldAt',
          ],
        },
      },
    })
  }
  try {
    await OrderStatusView.updateOne({ _id: orderId }, update, { upsert: true, updatePipeline: true })
  } catch (error) {
    if (error.code !== 11000) throw error
    // Another worker inserted the row concurrently. The same revision check still applies.
    await OrderStatusView.updateOne({ _id: orderId }, update, { updatePipeline: true })
  }

  const { model } = sources[source]
  // Order Step 16B.2 -> Acknowledge only the projected source revision so changes during processing remain pending.
  const filter = { _id: record._id, ...pending, dashboardRevision: record.dashboardRevision ?? { $exists: false } }
  if (isOrder && record.dashboardDeleted) {
    const deleted = await model.deleteOne({ ...filter, source: { $ne: 'external' }, 'webhookOutbox.0': { $exists: false } })
    if (!deleted.deletedCount) await model.updateOne(filter, { $set: { dashboardPending: false } }, { timestamps: false })
  } else {
    // If a newer change arrived during projection, leave it pending for the next pass.
    await model.updateOne(filter, { $set: { dashboardPending: false } }, { timestamps: false })
  }
}

export async function projectShipmentUpdate(orderId) {
  const records = await Promise.all(Object.entries(sources).map(async ([source, { model, fields }]) => [
    source,
    await model.findOne(source === 'order' ? { _id: orderId } : { orderId }).select(`${eventFields} ${fields}`).lean(),
  ]))
  for (const [source, record] of records) {
    if (record) await applyDashboardEvent(source, record)
  }
}

async function recoverAbandonedOwnershipHolds() {
  const holds = await OrderStatusView.find({ ownershipHoldAt: { $lte: new Date(Date.now() - abandonedHoldMs) } })
    .select('minimumOrderRevision')
    .sort({ ownershipHoldAt: 1 })
    .limit(batchSize)
    .lean()

  for (const { _id, minimumOrderRevision } of holds) {
    const order = await Order.findById(_id).select('dashboardRevision dashboardDeleted').lean()
    if (!order || order.dashboardDeleted || (order.dashboardRevision ?? 0) >= minimumOrderRevision) continue
    // Bump the source revision before reopening access. An interrupted transfer using the old revision can no longer commit.
    await Order.updateOne({
      _id,
      dashboardDeleted: { $ne: true },
      dashboardRevision: order.dashboardRevision ?? { $exists: false },
    }, withDashboardEvent('OrderDashboardReconciled', {}))
  }
}

export function startDashboardProjection({ delayMs = 0, pollMs = 250 } = {}) {
  const abort = new AbortController()
  const pause = (ms) => delay(ms, undefined, { signal: abort.signal, ref: false })

  const running = (async () => {
    while (!abort.signal.aborted) {
      try {
        await recoverAbandonedOwnershipHolds()
        const batches = await Promise.all(Object.entries(sources).map(async ([source, { model, fields }]) => {
          // Order Step 16B -> Independently poll pending order and shipment revisions, including orders awaiting backfill.
          const records = await model.find(pending)
            .select(`${eventFields} ${fields}`)
            .sort({ dashboardChangedAt: 1, _id: 1 })
            .limit(batchSize)
            .lean()
          return records.map((record) => ({ source, record }))
        }))
        const batch = batches.flat().sort((left, right) => changedAt(left.record) - changedAt(right.record))
        setOldestProjectionEvent(batch.length ? changedAt(batch[0].record) : null)

        // One delay per batch keeps the exercise reproducible with multiple pending orders.
        for (const [index, { source, record }] of batch.entries()) {
          if (abort.signal.aborted) break
          await context.with(extractTrace(record.dashboardTrace ?? {}), () =>
            startSpan('dashboard.projection.apply', async (span) => {
              if (!index && delayMs) await pause(delayMs)
              await applyDashboardEvent(source, record)
              span.setAttribute('projection.lag_seconds', Math.max(0, (Date.now() - changedAt(record)) / 1000))
            }, {
              'projection.name': 'order_status_view',
              'projection.event_type': record.dashboardEvent ?? 'Backfill',
              'projection.source': source,
              'projection.revision': record.dashboardRevision ?? 0,
            }),
          )
        }
      } catch (error) {
        if (!abort.signal.aborted) logger.warn('Dashboard projection will retry', { error })
      }
      if (!abort.signal.aborted) await pause(pollMs).catch(() => {})
    }
  })()

  return async () => {
    abort.abort()
    await running
  }
}
