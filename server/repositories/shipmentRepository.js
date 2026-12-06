import { Shipment } from '../models/Shipment.js'

export const shipmentRepository = {
  findByOrder: (orderId, sellerId) =>
    Shipment.findOne({ orderId, sellerId }).lean(),
  findByTrackingNumber: (trackingNumber) =>
    Shipment.findOne({ trackingNumber }).lean(),
  create: (shipment) => Shipment.create(shipment),
  applyEvent: async (id, allowedStatuses, event) => {
    const shipment = await Shipment.findOneAndUpdate(
      {
        _id: id,
        status: { $in: allowedStatuses },
        'events.eventId': { $ne: event.eventId },
      },
      {
        $set: { status: event.status },
        $push: { events: event },
      },
      { new: true, runValidators: true },
    ).lean()
    if (shipment) return { shipment, duplicate: false }

    const existing = await Shipment.findById(id).lean()
    if (existing?.events.some((item) => item.eventId === event.eventId)) {
      return { shipment: existing, duplicate: true }
    }
    return null
  },
}
