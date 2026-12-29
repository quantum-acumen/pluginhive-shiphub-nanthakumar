import mongoose from 'mongoose'

const subscription = new mongoose.Schema({
  sellerId: { type: String, required: true, index: true },
  url: String,
  secret: { type: String, select: false },
  events: [String],
  revokedAt: Date,
}, { timestamps: true })

const delivery = new mongoose.Schema({
  webhookId: mongoose.Schema.Types.ObjectId,
  sellerId: String,
  event: mongoose.Schema.Types.Mixed,
  state: String,
  attempts: Number,
  nextAttemptAt: Date,
  leaseToken: String,
  httpStatus: Number,
  finishedAt: Date,
}, { timestamps: true })

delivery.index({ webhookId: 1, 'event.id': 1 }, { unique: true })
delivery.index({ state: 1, nextAttemptAt: 1 })
delivery.index({ webhookId: 1, sellerId: 1, createdAt: -1 })

export const WebhookSubscription = mongoose.model('WebhookSubscription', subscription)
export const WebhookDelivery = mongoose.model('WebhookDelivery', delivery)
