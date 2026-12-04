import mongoose from 'mongoose'
import { randomUUID } from 'node:crypto'

const orderSchema = new mongoose.Schema(
  {
    orderNumber: {
      type: String,
      required: true,
      unique: true,
      default: () => `SH-${new Date().getUTCFullYear()}-${randomUUID().slice(0, 8).toUpperCase()}`,
    },
    customerName: { type: String, required: true, trim: true, maxlength: 120 },
    origin: { type: String, required: true, trim: true, maxlength: 120 },
    destination: { type: String, required: true, trim: true, maxlength: 120 },
    status: {
      type: String,
      enum: ['Pending', 'In Transit', 'Delivered'],
      default: 'Pending',
      required: true,
    },
    shipmentDate: { type: Date, required: true },
    estimatedDelivery: { type: Date, required: true },
    packageCount: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    weightKg: { type: Number, required: true, min: 0.01 },
    idempotencyKey: { type: String, select: false },
    requestHash: { type: String, select: false },
  },
  { timestamps: { createdAt: true, updatedAt: true } },
)

orderSchema.index(
  { idempotencyKey: 1 },
  { unique: true, sparse: true, name: 'unique_idempotency_key' },
)
orderSchema.index({ createdAt: -1 })
orderSchema.index({ status: 1, shipmentDate: 1 })

export const Order = mongoose.model('Order', orderSchema)
