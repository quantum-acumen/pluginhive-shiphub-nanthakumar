import { Shipment } from '../models/Shipment.js'
import { dashboardEvent, withDashboardEvent } from '../db/dashboardEvents.js'

async function applyShipmentEvent(shipmentFilter, allowedStatuses, event) {
  // Tracking Step 06.1 -> Guard the MongoDB transition against duplicate event IDs and older milestones.
  const newerStatusEvent = { occurredAt: { $gt: event.occurredAt }, eventType: { $ne: 'MANIFESTED' } }
  const shipment = await Shipment.findOneAndUpdate(
    {
      ...shipmentFilter,
      status: { $in: allowedStatuses },
      'events.eventId': { $ne: event.eventId },
      events: { $not: { $elemMatch: newerStatusEvent } },
    },
    withDashboardEvent('ShipmentStatusChanged', {
      $set: { status: event.status },
      $push: { events: event },
    }),
    { new: true, runValidators: true },
  ).lean()
  if (shipment) return { shipment, duplicate: false }

  const existing = await Shipment.findOne(shipmentFilter).lean()
  if (!existing) return null
  const duplicate = existing.events.some((item) => item.eventId === event.eventId ||
    (item.eventType !== 'MANIFESTED' && item.occurredAt > event.occurredAt))
  return duplicate ? { shipment: existing, duplicate } : { shipment: existing, rejected: true }
}

export const shipmentRepository = {
  findByOrder: (orderId) => Shipment.findOne({ orderId }).lean(),
  findByTrackingNumber: (trackingNumber) =>
    Shipment.findOne({ trackingNumber }).lean(),
  create: (shipment) => Shipment.create({ ...shipment, ...dashboardEvent('ShipmentLabelCreated'), dashboardRevision: 1 }),
  createIfMissingForOrder: async (shipment) => {
    try {
      const result = await Shipment.findOneAndUpdate(
        { orderId: shipment.orderId },
        { $setOnInsert: { ...shipment, ...dashboardEvent('ShipmentLabelCreated'), dashboardRevision: 1 } },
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
        $push: { events: event },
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
