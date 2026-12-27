import mongoose from 'mongoose'

const schema = new mongoose.Schema({
  sellerId: { type: String, required: true, index: true },
  name: String,
  hash: { type: String, required: true, unique: true, select: false },
  prefix: String,
  scopes: [String],
  expiresAt: Date,
  revokedAt: Date,
  rotatedAt: Date,
  lastUsedAt: Date,
  minute: Number,
  minuteCount: Number,
}, { timestamps: true })

export const IntegrationKey = mongoose.model('IntegrationKey', schema)
