import { randomUUID } from 'node:crypto'
import { Schema } from 'mongoose'

export const webhookOutboxField = [new Schema({
  id: String,
  type: { type: String },
  occurredAt: Date,
  sellerId: String,
  status: String,
}, { _id: false })]

export function webhookEvent(type, sellerId, status) {
  return { id: randomUUID(), type, occurredAt: new Date(), sellerId, status }
}
