import mongoose from 'mongoose'
import { OrderStatusView } from '../models/OrderStatusView.js'
import { Order } from '../models/Order.js'
import { User } from '../models/users.js'
import { Shipment } from '../models/Shipment.js'
import { IntegrationKey } from '../models/IntegrationKey.js'
import { WebhookSubscription, WebhookDelivery } from '../models/OutboundWebhook.js'
import { BulkJob } from '../models/BulkJob.js'
import { Product } from '../models/Product.js'
import { ensureSellerIdempotencyIndex } from './orderIdempotency.js'

export async function connectMongo(uri, serverSelectionTimeoutMS = 5000, initialize = true) {
  if (!uri) throw new Error('MONGODB_URI is required.')
  await mongoose.connect(uri, { serverSelectionTimeoutMS, autoIndex: initialize, autoCreate: initialize })
  if (initialize) {
    await Promise.all([
      Order.init().then(ensureSellerIdempotencyIndex),
      User.init(), Shipment.init(), OrderStatusView.init(), Product.init(), BulkJob.init(),
      IntegrationKey.init(), WebhookSubscription.init(), WebhookDelivery.init(),
    ])
    // Shipment updates already reject duplicate IDs atomically within each shipment.
    // The legacy global index incorrectly rejects valid IDs on other shipments.
    const indexes = await Shipment.collection.indexes()
    const globalEventIndex = indexes.find(({ name, key, unique }) =>
      name === 'events.eventId_1' && unique && key['events.eventId'] === 1 && Object.keys(key).length === 1)
    if (globalEventIndex) {
      try { await Shipment.collection.dropIndex(globalEventIndex.name) } catch (error) {
        if (error.code !== 27) throw error
      }
    }
  }
}

export async function disconnectMongo() {
  await mongoose.disconnect()
}

export function loadLegacyCarrierRateCards() {
  return mongoose.connection.collection('carrier_rate_cards').find().toArray()
}
