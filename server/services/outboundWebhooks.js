import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import mongoose from 'mongoose'
import { HttpError, notFound } from '../errors.js'
import { Order } from '../models/Order.js'
import { Shipment } from '../models/Shipment.js'
import { WebhookDelivery, WebhookSubscription } from '../models/OutboundWebhook.js'
import { recordOutboundWebhook } from '../../observability/metrics.js'
import { logger } from '../logger.js'
import { deliverWebhook, resolveWebhookUrl } from './webhookEndpoint.js'

export const webhookTypes = ['order.created', 'label.generated', 'shipment.status_updated', 'shipment.delivered', 'shipment.cancelled']

export function createOutboundWebhooks(key, { subscriptions = WebhookSubscription, deliveries = WebhookDelivery, send = deliverWebhook, resolveEndpoint = resolveWebhookUrl } = {}) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('OUTBOUND_WEBHOOK_KEY must be 32 bytes encoded as base64url.')
  const encryptionKey = Buffer.from(key, 'base64url')
  function encrypt(secret) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv)
    return Buffer.concat([iv, cipher.update(secret), cipher.final(), cipher.getAuthTag()]).toString('base64url')
  }
  function decrypt(value) {
    const data = Buffer.from(value, 'base64url')
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey, data.subarray(0, 12))
    decipher.setAuthTag(data.subarray(-16))
    return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()])
  }

  async function dispatchOutbox() {
    for (const model of [Order, Shipment]) {
      const sources = await model.find({ 'webhookOutbox.id': { $exists: true } })
        .select('sellerId orderId webhookOutbox').limit(25).lean()
      for (const source of sources) {
        for (const event of source.webhookOutbox) {
          const sellerId = event.sellerId ?? source.sellerId
          const keys = await subscriptions.find({
            sellerId, revokedAt: null, events: event.type, createdAt: { $lte: event.occurredAt },
          }).select('_id').lean()
          for (const { _id: webhookId } of keys) {
            const match = { webhookId, 'event.id': event.id }
            try {
              await deliveries.updateOne(match, { $setOnInsert: {
                webhookId, sellerId, state: 'queued', attempts: 0, nextAttemptAt: new Date(),
                event: { id: event.id, type: event.type, occurredAt: event.occurredAt, orderId: String(source.orderId ?? source._id), status: event.status },
              } }, { upsert: true })
            } catch (error) {
              if (error.code !== 11000) throw error
            }
          }
          await model.updateOne({ _id: source._id }, { $pull: { webhookOutbox: { id: event.id } } }, { timestamps: false })
        }
        if (model === Order) {
          await model.deleteOne({ _id: source._id, dashboardDeleted: true, dashboardPending: false,
            source: { $ne: 'external' }, 'webhookOutbox.0': { $exists: false } })
        }
      }
    }
  }

  async function sendNext() {
    const now = new Date()
    const leaseToken = randomUUID()
    const entry = await deliveries.findOneAndUpdate({
      state: 'queued', nextAttemptAt: { $lte: now },
    }, { $set: { nextAttemptAt: new Date(Date.now() + 45_000), leaseToken }, $inc: { attempts: 1 } },
    { sort: { nextAttemptAt: 1 }, returnDocument: 'after' }).lean()
    if (!entry) return false
    const subscription = await subscriptions.findOne({ _id: entry.webhookId, sellerId: entry.sellerId, revokedAt: null })
      .select('+secret').lean()
    let state = subscription ? 'failed' : 'cancelled'
    let httpStatus
    if (subscription && entry.attempts <= 6) {
      try {
        const body = JSON.stringify(entry.event)
        const timestamp = String(Math.floor(Date.now() / 1000))
        const signature = createHmac('sha256', decrypt(subscription.secret)).update(timestamp + '.' + body).digest('hex')
        httpStatus = await send(subscription.url, body, {
          'X-ShipHub-Event-Id': entry.event.id, 'X-ShipHub-Timestamp': timestamp, 'X-ShipHub-Signature': 'sha256=' + signature,
        })
        if (httpStatus >= 200 && httpStatus < 300) state = 'delivered'
        else if (httpStatus === 429 || httpStatus >= 500) state = 'queued'
      } catch (error) {
        if (error.code !== 'INVALID_WEBHOOK_URL') state = 'queued'
      }
    }
    if (entry.attempts >= 6 && state === 'queued') state = 'failed'
    await deliveries.updateOne({ _id: entry._id, leaseToken }, {
      $set: {
        state, httpStatus: httpStatus ?? null,
        ...(state === 'queued' ? { nextAttemptAt: new Date(Date.now() + 10_000 * 2 ** entry.attempts) } : { finishedAt: new Date() }),
      },
      $unset: { leaseToken: 1 },
    })
    recordOutboundWebhook(state)
    return true
  }

  return {
    async create(sellerId, { url, events } = {}) {
      if (!Array.isArray(events) || !events.length || events.some((type) => !webhookTypes.includes(type))) {
        throw new HttpError(400, 'INVALID_WEBHOOK_EVENTS', 'Select supported webhook event types.')
      }
      let target
      try { target = (await resolveEndpoint(url)).url } catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(400, 'INVALID_WEBHOOK_URL', 'The public webhook hostname could not be resolved.')
      }
      const secret = randomBytes(32).toString('base64url')
      const saved = await subscriptions.create({ sellerId, url: target.href, events: [...new Set(events)], secret: encrypt(secret) })
      return { id: String(saved._id), url: saved.url, events: saved.events, secret }
    },
    async list(sellerId) {
      return subscriptions.find({ sellerId, revokedAt: null }).select('url events createdAt').sort({ createdAt: -1 }).limit(100).lean()
    },
    async revoke(sellerId, id) {
      if (!mongoose.isObjectIdOrHexString(id)) throw notFound('Webhook')
      await subscriptions.updateOne({ _id: id, sellerId, revokedAt: null }, { revokedAt: new Date() })
    },
    async history(sellerId, id) {
      if (!mongoose.isObjectIdOrHexString(id)) throw notFound('Webhook')
      return deliveries.find({ webhookId: id, sellerId })
        .select('event state attempts httpStatus finishedAt').sort({ createdAt: -1 }).limit(50).lean()
    },
    start() {
      const stop = new AbortController()
      const loop = (async () => {
        while (!stop.signal.aborted) {
          try {
            await dispatchOutbox()
            if (await sendNext()) continue
          } catch (error) {
            logger.warn('Webhook worker will retry', { code: error.code ?? error.name })
          }
          await pause(1000, undefined, { signal: stop.signal }).catch(() => {})
        }
      })()
      return async () => { stop.abort(); await loop }
    },
  }
}
