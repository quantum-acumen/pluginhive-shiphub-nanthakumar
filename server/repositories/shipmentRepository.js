import { webhookEvent } from '../db/webhookOutbox.js'
import { Shipment } from '../models/Shipment.js'
import { dashboardEvent, withDashboardEvent } from '../db/dashboardEvents.js'
import { randomUUID } from 'node:crypto'

const pendingDocument = (message) => ({ message, nextAttemptAt: new Date() })

function statusOutbox(status) {
  if (!process.env.OUTBOUND_WEBHOOK_KEY) return {}
  const types = ['shipment.status_updated']
  if (status === 'Delivered') types.push('shipment.delivered')
  if (status === 'Cancelled') types.push('shipment.cancelled')
  return { webhookOutbox: { $each: types.map((type) => webhookEvent(type, undefined, status)) } }
}

function newShipment(shipment, labelMessage) {
  return {
    ...shipment, ...dashboardEvent('ShipmentLabelCreated'), dashboardRevision: 1,
    ...(labelMessage ? { labelDocument: pendingDocument(labelMessage) } : {}),
    ...(process.env.OUTBOUND_WEBHOOK_KEY ? {
      webhookOutbox: [webhookEvent('label.generated', shipment.sellerId, shipment.status)],
    } : {}),
  }
}

async function applyShipmentEvent(shipmentFilter, allowedStatuses, event) {
  // Tracking Step 06.1 -> Guard the MongoDB transition against duplicate event IDs and older milestones.
  const newerStatusEvent = { occurredAt: { $gt: event.occurredAt }, eventType: { $ne: 'MANIFESTED' }, historical: { $ne: true } }
  const shipment = await Shipment.findOneAndUpdate(
    {
      ...shipmentFilter,
      status: { $in: allowedStatuses },
      'events.eventId': { $ne: event.eventId },
      events: { $not: { $elemMatch: newerStatusEvent } },
    },
    withDashboardEvent('ShipmentStatusChanged', {
      $set: { status: event.status },
      $push: { events: event, ...statusOutbox(event.status) },
    }),
    { new: true, runValidators: true },
  ).lean()
  if (shipment) return { shipment, duplicate: false }

  const existing = await Shipment.findOne(shipmentFilter).lean()
  if (!existing) return null
  if (existing.events.some((item) => item.eventId === event.eventId)) return { shipment: existing, duplicate: true, ...(existing.events.some((item) => item.eventId === event.eventId && item.historical) ? { historical: true } : {}) }
  if (existing.events.some((item) => !item.historical && item.occurredAt > event.occurredAt && item.eventType !== 'MANIFESTED')) {
    // Preserve delayed carrier history without applying an older event to the current status.
    const historical = await Shipment.findOneAndUpdate(
      { _id: existing._id, 'events.eventId': { $ne: event.eventId } }, { $push: { events: { ...event, historical: true } } },
      { returnDocument: 'after', runValidators: true },
    ).lean()
    return { shipment: historical ?? existing, duplicate: true, historical: true }
  }
  return { shipment: existing, rejected: true }
}

export const shipmentRepository = {
  findByOrder: (orderId) => Shipment.findOne({ orderId }).lean(),
  findByTrackingNumber: (trackingNumber, sellerId) =>
    Shipment.findOne({ trackingNumber, ...(sellerId === undefined ? {} : { sellerId }) }).lean(),
  create: (shipment, labelMessage) => Shipment.create(newShipment(shipment, labelMessage)),
  createIfMissingForOrder: async (shipment, labelMessage) => {
    try {
      const result = await Shipment.findOneAndUpdate(
        { orderId: shipment.orderId },
        { $setOnInsert: newShipment(shipment, labelMessage) },
        {
          upsert: true,
          new: true,
          runValidators: true,
          includeResultMetadata: true,
        },
      ).lean()
      return {
        shipment: result.value,
        replayed: Boolean(result.lastErrorObject?.updatedExisting),
      }
    } catch (error) {
      if (error?.code !== 11000) throw error
      const existing = await Shipment.findOne({ orderId: shipment.orderId }).lean()
      if (existing) return { shipment: existing, replayed: true }
      throw error
    }
  },
  markManifested: (id, manifestReference, manifestCreatedAt, event, manifestMessage) =>
    Shipment.findOneAndUpdate(
      { _id: id, status: 'LabelCreated', manifestReference: { $exists: false } },
      withDashboardEvent('ShipmentStatusChanged', {
        $set: {
          status: 'Manifested',
          manifestReference,
          manifestCreatedAt,
          ...(manifestMessage ? { manifestDocument: pendingDocument(manifestMessage) } : {}),
        },
        $push: { events: event, ...statusOutbox(event.status) },
      }),
      { new: true, runValidators: true },
    ).lean(),
  queueDocument: (shipmentId, type, message) => {
    const path = `${type}Document`
    return Shipment.updateOne({ id: shipmentId, [path]: { $exists: false } }, {
      $set: { [path]: pendingDocument(message) },
    }, { timestamps: false })
  },
  async claimDocument(type) {
    const path = `${type}Document`
    const leaseToken = randomUUID()
    const shipment = await Shipment.findOneAndUpdate({ [`${path}.nextAttemptAt`]: { $lte: new Date() } }, {
      $set: { [`${path}.nextAttemptAt`]: new Date(Date.now() + 30_000), [`${path}.leaseToken`]: leaseToken },
    }, { sort: { [`${path}.nextAttemptAt`]: 1 }, returnDocument: 'after', timestamps: false }).select(path).lean()
    if (!shipment) return null
    return { id: shipment._id, leaseToken, message: shipment[path].message }
  },
  finishDocument(type, { id, leaseToken }, sent) {
    const path = `${type}Document`
    const update = sent ? { $set: { [path]: { sentAt: new Date() } } } : { $unset: { [`${path}.leaseToken`]: 1 } }
    return Shipment.updateOne({ _id: id, [`${path}.leaseToken`]: leaseToken }, update, { timestamps: false })
  },
  applyEvent: async (id, allowedStatuses, event) => {
    const result = await applyShipmentEvent({ _id: id }, allowedStatuses, event)
    return result?.rejected ? null : result
  },
  applyCarrierEvent: (trackingNumber, carrierCode, allowedStatuses, event) =>
    applyShipmentEvent({ trackingNumber, carrierCode }, allowedStatuses, event),
}
