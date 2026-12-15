import mongoose from 'mongoose'

const schema = new mongoose.Schema({
  _id: mongoose.Schema.Types.ObjectId,
  sellerId: String,
  deleted: Boolean,
  orderNumber: String,
  customerName: String,
  origin: String,
  destination: String,
  shipmentDate: Date,
  estimatedDelivery: Date,
  orderStatus: String,
  shipmentStatus: String,
  carrierCode: String,
  carrierName: String,
  trackingNumber: String,
  createdAt: Date,
  orderRevision: Number,
  minimumOrderRevision: Number,
  ownershipHoldAt: Date,
  shipmentRevision: Number,
}, { collection: 'order_status_view', versionKey: false })

schema.index({ sellerId: 1, deleted: 1, createdAt: -1, _id: -1 })
schema.index({ ownershipHoldAt: 1 }, { sparse: true })

export const OrderStatusView = mongoose.model('OrderStatusView', schema)
