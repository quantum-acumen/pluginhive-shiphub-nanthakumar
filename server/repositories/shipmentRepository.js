import { webhookEvent } from '../db/webhookOutbox.js'
import { Shipment } from '../models/Shipment.js'
import { dashboardEvent, withDashboardEvent } from '../db/dashboardEvents.js'

function statusOutbox(status) {
  if (!process.env.OUTBOUND_WEBHOOK_KEY) return {}
  const types = ['shipment.status_updated']
  if (status === 'Delivered') types.push('shipment.delivered')
  if (status === 'Cancelled') types.push('shipment.cancelled')
  return { webhookOutbox: { $each: types.map((type) => webhookEvent(type, undefined, status)) } }
}

function newShipment(shipment) {
  return {
    ...shipment, ...dashboardEvent('ShipmentLabelCreated'), dashboardRevision: 1,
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
  findByTrackingNumber: (trackingNumber) =>
    Shipment.findOne({ trackingNumber }).lean(),
  create: (shipment) => Shipment.create(newShipment(shipment)),
  createIfMissingForOrder: async (shipment) => {
    try {
      const result = await Shipment.findOneAndUpdate(
        { orderId: shipment.orderId },
        { $setOnInsert: newShipment(shipment) },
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
  markManifested: (id, manifestReference, manifestCreatedAt, event) =>
    Shipment.findOneAndUpdate(
      { _id: id, status: 'LabelCreated', manifestReference: { $exists: false } },
      withDashboardEvent('ShipmentStatusChanged', {
        $set: {
          status: 'Manifested',
          manifestReference,
          manifestCreatedAt,
        },
        $push: { events: event, ...statusOutbox(event.status) },
      }),
      { new: true, runValidators: true },
    ).lean(),
  applyEvent: async (id, allowedStatuses, event) => {
    const result = await applyShipmentEvent({ _id: id }, allowedStatuses, event)
    return result?.rejected ? null : result
  },
  applyCarrierEvent: (trackingNumber, carrierCode, allowedStatuses, event) =>
    applyShipmentEvent({ trackingNumber, carrierCode }, allowedStatuses, event),
}
