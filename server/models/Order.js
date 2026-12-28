import mongoose from 'mongoose'
import { randomUUID } from 'node:crypto'
import { webhookOutboxField } from '../db/webhookOutbox.js'
import { dashboardEventFields } from '../db/dashboardEvents.js'

export const sellerIdempotencyIndex = {
  key: { idempotencyKey: 1, idempotencySellerId: 1 },
  options: {
    name: 'unique_seller_idempotency_key',
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
  },
}

const orderSchema = new mongoose.Schema(
  {
    ...dashboardEventFields,
    webhookOutbox: webhookOutboxField,
    dashboardDeleted: Boolean,
    source: { type: String, enum: ['manual', 'import', 'external'] },
    integration: {
      platform: String,
      storeId: String,
      externalOrderId: String,
    },
    orderNumber: {
      type: String,
      required: true,
      unique: true,
      default: () => `SH-${new Date().getUTCFullYear()}-${randomUUID().slice(0, 8).toUpperCase()}`,
    },
    customerName: { type: String, required: true, trim: true, maxlength: 120 },
    productName: { type: String, trim: true, maxlength: 120 },
    productCategory: { type: String, trim: true, maxlength: 120 },
    shipmentType: { type: String, enum: ['DOMESTIC', 'INTERNATIONAL'] },
    senderCountryCode: String,
    receiverCountryCode: String,
    senderAddress: mongoose.Schema.Types.Mixed,
    receiverAddress: mongoose.Schema.Types.Mixed,
    customs: mongoose.Schema.Types.Mixed,
    dimensions: mongoose.Schema.Types.Mixed,
    productId: String,
    productQuantity: Number,
    origin: { type: String, required: true, trim: true, maxlength: 120 },
    destination: { type: String, required: true, trim: true, maxlength: 120 },
    status: {
      type: String,
      enum: ['Pending', 'In Transit', 'Delivered', 'Cancelled'],
      default: 'Pending',
      required: true,
    },
    sellerId: { type: String, required: true, index: true },
    shipmentDate: { type: Date, required: true },
    estimatedDelivery: { type: Date, required: true },
    packageCount: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    weightKg: { type: Number, required: true, min: 0.01 },
    selectedRate: {
      rateId: { type: String },
      carrierCode: { type: String },
      carrierName: { type: String },
      serviceName: { type: String },
      price: { type: Number, min: 0 },
      currency: { type: String },
      estimatedDeliveryDays: { type: Number, min: 1 },
      dimensions: {
        lengthCm: { type: Number, min: 0.01 },
        widthCm: { type: Number, min: 0.01 },
        heightCm: { type: Number, min: 0.01 },
      },
      selectedAt: { type: Date },
      pricingBreakdown: {
        configurationId: String,
        revision: Number,
        zone: String,
        pricingType: String,
        baseRate: Number,
        surcharge: Number,
        customsProcessingFee: Number,
        estimatedDutiesAndTaxes: Number,
        chargeableWeightKg: Number,
        volumetricWeightKg: Number,
        total: Number,
      },
    },
    cancellation: {
      cancelledAt: Date,
      cancelledBy: String,
      previousStatus: String,
    },
    labelRequest: {
      token: String,
      startedAt: Date,
    },
    generatedLabel: mongoose.Schema.Types.Mixed,
    idempotencySellerId: {
      type: String, select: false,
      required() { return typeof this.idempotencyKey === 'string' },
    },
    idempotencyKey: { type: String, select: false },
    requestHash: { type: String, select: false },
  },
  { timestamps: { createdAt: true, updatedAt: true } },
)

orderSchema.index(sellerIdempotencyIndex.key, sellerIdempotencyIndex.options)
orderSchema.index(
  { sellerId: 1, 'integration.platform': 1, 'integration.storeId': 1, 'integration.externalOrderId': 1 },
  { unique: true, partialFilterExpression: { 'integration.externalOrderId': { $type: 'string' } }, name: 'unique_external_order' },
)
orderSchema.index({ createdAt: -1, _id: -1 })
orderSchema.index({ sellerId: 1, createdAt: -1, _id: -1 })
orderSchema.index({ status: 1, shipmentDate: 1 })
orderSchema.index({ shipmentDate: -1, _id: -1 })
orderSchema.index({ sellerId: 1, shipmentDate: -1, _id: -1 })
orderSchema.index({ sellerId: 1, status: 1, shipmentDate: -1, _id: -1 })

orderSchema.index({ dashboardPending: 1, dashboardChangedAt: 1, _id: 1 })

orderSchema.index({ 'webhookOutbox.id': 1 }, { sparse: true })

export const Order = mongoose.model('Order', orderSchema)
