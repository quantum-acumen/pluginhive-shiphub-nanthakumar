import mongoose from 'mongoose'
import { randomUUID } from 'node:crypto'
import { webhookOutboxField } from '../db/webhookOutbox.js'
import { dashboardEventFields } from '../db/dashboardEvents.js'

const shipmentEventSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true },
    eventType: { type: String, required: true },
    status: { type: String, required: true },
    occurredAt: { type: Date, required: true },
    message: { type: String, maxlength: 240 },
    historical: Boolean,
  },
  { _id: false },
)

const documentOutboxSchema = new mongoose.Schema({
  message: mongoose.Schema.Types.Mixed,
  nextAttemptAt: Date,
  leaseToken: String,
  sentAt: Date,
}, { _id: false })

const shipmentSchema = new mongoose.Schema(
  {
    ...dashboardEventFields,
    webhookOutbox: webhookOutboxField,
    labelDocument: documentOutboxSchema,
    manifestDocument: documentOutboxSchema,
    id: {
      type: String,
      required: true,
      default: () => randomUUID(),
      unique: true,
    },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true },
    sellerId: { type: String, required: true },
    carrierCode: { type: String, required: true },
    carrierName: { type: String, required: true },
    serviceName: { type: String, required: true },
    rateId: { type: String, required: true },
    price: { type: Number, min: 0, required: true },
    currency: { type: String, required: true },
    trackingNumber: { type: String, required: true },
    labelReference: { type: String, required: true },
    manifestReference: { type: String },
    manifestCreatedAt: { type: Date },
    status: {
      type: String,
      enum: [
        'LabelCreated',
        'Manifested',
        'PickedUp',
        'InTransit',
        'OutForDelivery',
        'Delivered',
        'Exception',
        'Cancelled',
      ],
      required: true,
    },
    events: { type: [shipmentEventSchema], default: [] },
  },
  { timestamps: true },
)

shipmentSchema.index({ orderId: 1 }, { unique: true })
shipmentSchema.index({ trackingNumber: 1 }, { unique: true })
shipmentSchema.index({ carrierCode: 1 })
shipmentSchema.index({ status: 1, orderId: 1 })
shipmentSchema.index({ 'events.eventId': 1 }, { unique: true, sparse: true })

shipmentSchema.index({ dashboardPending: 1, dashboardChangedAt: 1, _id: 1 })

shipmentSchema.index({ 'webhookOutbox.id': 1 }, { sparse: true })
shipmentSchema.index({ 'labelDocument.nextAttemptAt': 1 }, { sparse: true })
shipmentSchema.index({ 'manifestDocument.nextAttemptAt': 1 }, { sparse: true })

export const Shipment = mongoose.model('Shipment', shipmentSchema)
