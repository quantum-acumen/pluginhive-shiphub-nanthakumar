import mongoose from 'mongoose'

const rowSchema = new mongoose.Schema({
  state: String,
  attempts: { type: Number, default: 0 },
  orderId: String,
  code: String,
  message: String,
  dimensions: { type: new mongoose.Schema({
    lengthCm: Number, widthCm: Number, heightCm: Number,
  }, { _id: false }) },
}, { _id: false })

const schema = new mongoose.Schema({
  sellerId: { type: String, required: true },
  kind: { type: String, enum: ['import', 'labels'], required: true },
  key: { type: String, required: true, select: false },
  fingerprint: { type: String, required: true, select: false },
  uploadHash: { type: String, select: false },
  format: String,
  external: Boolean,
  objectKey: String,
  orderIds: [String],
  mode: String,
  policy: String,
  correlationId: String,
  traceContext: { traceparent: String, tracestate: String },
  generation: { type: Number, default: 1 },
  status: String,
  rows: [rowSchema],
  publishAfter: Date,
  dispatchDelayed: Boolean,
  leaseUntil: Date,
  leaseToken: String,
}, { timestamps: true })

schema.index({ sellerId: 1, kind: 1, key: 1 }, { unique: true })
schema.index({ sellerId: 1, uploadHash: 1 }, {
  name: 'unique_csv_upload_by_seller',
  unique: true,
  partialFilterExpression: { uploadHash: { $type: 'string' } },
})
schema.index({ kind: 1, publishAfter: 1 }, { sparse: true })

export const BulkJob = mongoose.model('BulkJob', schema)
