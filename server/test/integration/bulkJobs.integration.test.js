import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import mongoose from 'mongoose'
import { connectMongo, disconnectMongo } from '../../db/mongo.js'
import { BulkJob } from '../../models/BulkJob.js'
import { Order } from '../../models/Order.js'
import { setTimeout as delay } from 'node:timers/promises'
import { WebhookSubscription, WebhookDelivery } from '../../models/OutboundWebhook.js'
import { createOutboundWebhooks } from '../../services/outboundWebhooks.js'
import { IntegrationKey } from '../../models/IntegrationKey.js'
import { createBulkJobs } from '../../services/bulkJobs.js'
import { createIntegrationKeys } from '../../services/integrationKeys.js'
import * as orderService from '../../services/orderService.js'
import { orderRepository } from '../../repositories/orderRepository.js'
import { HttpError } from '../../errors.js'

const integration = process.env.TEST_MONGODB_URI ? describe : describe.skip
const seller = { role: 'seller', sellerId: randomUUID() }
const references = {
  referenceService: { getSeller: async () => ({ isActive: true }) },
  userService: { getSellerAccount: async () => ({ isActive: true }) },
}
const order = { customerName: 'River', origin: 'Chennai', destination: 'Delhi',
  shipmentDate: '2027-01-03', estimatedDelivery: '2027-01-04', weightKg: 5, packageCount: 1 }

integration('bulk jobs and integration keys with MongoDB', () => {
  beforeAll(() => connectMongo(process.env.TEST_MONGODB_URI))
  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await Promise.all([Order.deleteMany({ $or: [{ sellerId: seller.sellerId }, { idempotencySellerId: seller.sellerId }] }),
        BulkJob.deleteMany({ sellerId: seller.sellerId }),
        IntegrationKey.deleteMany({ sellerId: seller.sellerId }), WebhookSubscription.deleteMany({ sellerId: seller.sellerId }),
        WebhookDelivery.deleteMany({ sellerId: seller.sellerId })])
    }
    await disconnectMongo()
  })
  function tools(services = {}) {
    const objects = new Map()
    const s3 = { async send({ input }) {
      if (input.Body) objects.set(input.Key, input.Body)
      return { Body: { transformToString: async () => objects.get(input.Key) } }
    } }
    return createBulkJobs({ bucket: 'test', s3, orderService, ...references, ...services })
  }

  test('dry run, partial success, repeated upload, generation isolation, and seller authorization', async () => {
    const jobs = tools()
    const payload = { format: 'json', content: JSON.stringify([order, { ...order, weightKg: 0 }]) }
    const idempotency = randomUUID()
    const first = await Promise.all([jobs.create('import', seller, payload, idempotency), jobs.create('import', seller, payload, idempotency)])
    const [job] = first
    expect(first[1].jobId).toBe(job.jobId)
    await expect(jobs.get('import', job.jobId, { role: 'seller', sellerId: randomUUID() })).rejects.toMatchObject({ status: 404 })
    await Promise.all([1, 2].map(() => jobs.process('import', { jobId: job.jobId, generation: 1 }, async () => {})))
    expect(await jobs.get('import', job.jobId, seller)).toMatchObject({ successful: 1, failed: 1, canConfirm: true })
    expect(await Order.countDocuments({ idempotencyKey: `bulk.${job.jobId}.0` })).toBe(0)

    expect(await jobs.restart('import', job.jobId, seller, true)).toMatchObject({ status: 'Queued', total: 2 })
    await jobs.process('import', { jobId: job.jobId, generation: 1 }, async () => {})
    expect(await jobs.get('import', job.jobId, seller)).toMatchObject({ status: 'Queued' })
    await Promise.all([1, 2, 3].map(() => jobs.process('import', { jobId: job.jobId, generation: 2 }, async () => {})))
    expect(await jobs.get('import', job.jobId, seller)).toMatchObject({ status: 'Completed with errors', successful: 1, processed: 2 })
    expect(await Order.countDocuments({ idempotencyKey: `bulk.${job.jobId}.0` })).toBe(1)
  })

  test('recovers a lost lease and retries only transient label failures', async () => {
    const orderIds = Array.from({ length: 3 }, () => new mongoose.Types.ObjectId().toHexString()).sort()
    const calls = new Map()
    let recovered = false
    const jobs = tools({ shipmentService: {
      async createLabel(id, sellerId) {
        expect(sellerId).toBe(seller.sellerId)
        calls.set(id, (calls.get(id) ?? 0) + 1)
        if (id === orderIds[0]) throw new HttpError(409, 'RATE_SELECTION_REQUIRED', 'Select a rate.')
        if (id === orderIds[1] && !recovered) throw new HttpError(503, 'CARRIER_UNAVAILABLE', 'Retry later.')
      },
    } })
    const created = await jobs.create('labels', seller, { orderIds }, randomUUID())
    const { jobId } = created
    await BulkJob.updateOne({ _id: jobId }, { leaseToken: 'crashed-worker', leaseUntil: new Date(0) })
    await jobs.process('labels', { jobId, generation: 1 }, async () => {})
    expect(await jobs.get('labels', jobId, seller)).toMatchObject({ status: 'Completed with errors', successful: 1, failed: 2 })
    recovered = true
    await jobs.restart('labels', jobId, seller)
    await jobs.process('labels', { jobId, generation: 2 }, async () => {})
    expect(await jobs.get('labels', jobId, seller)).toMatchObject({ successful: 2, failed: 1 })
    expect([...calls.values()]).toEqual([1, 4, 1])
  })

  test('a resumed import does not duplicate a row whose order was reassigned', async () => {
    const jobs = tools()
    const { jobId } = await jobs.create('import', seller, { format: 'json', content: JSON.stringify([order]) }, randomUUID())
    await jobs.process('import', { jobId, generation: 1 }, async () => {})
    await jobs.restart('import', jobId, seller, true)

    const key = `bulk.${jobId}.0`
    const created = await orderService.createOrder(order, key, orderRepository, seller.sellerId, { source: 'import' })
    await orderService.assignOrder(created.order.id, randomUUID(), orderRepository)
    await jobs.process('import', { jobId, generation: 2 }, async () => {})

    expect(await jobs.get('import', jobId, seller)).toMatchObject({
      failed: 1,
      rows: [{ state: 'invalid', code: 'ORDER_REASSIGNED' }],
    })
    expect(await Order.countDocuments({ idempotencySellerId: seller.sellerId, idempotencyKey: key })).toBe(1)
  })

  test('leaves unprocessed rows available for the next delivery after graceful shutdown', async () => {
    const orderIds = [new mongoose.Types.ObjectId().toHexString(), new mongoose.Types.ObjectId().toHexString()]
    const stop = new AbortController()
    const calls = []
    const jobs = tools({ shipmentService: {
      async createLabel(id) { calls.push(id); stop.abort() },
    } })
    const { jobId } = await jobs.create('labels', seller, { orderIds }, randomUUID())
    const message = { jobId, generation: 1 }
    await expect(jobs.process('labels', message, async () => {}, stop.signal)).resolves.toBe(false)
    expect(await jobs.get('labels', jobId, seller)).toMatchObject({ successful: 1, remaining: 1 })
    await jobs.process('labels', message, async () => {})
    expect(await jobs.get('labels', jobId, seller)).toMatchObject({ status: 'Completed', successful: 2 })
    expect(calls).toEqual(orderIds)
  })

  test('rotates and revokes seller-scoped API keys and enforces permissions and rate limits', async () => {
    const keys = createIntegrationKeys(references)
    const initial = await keys.create(seller.sellerId, { name: 'Connector', scopes: ['orders:read'], expiresInDays: 5 })
    expect(await keys.list(seller.sellerId)).not.toEqual(expect.arrayContaining([expect.objectContaining({ key: initial.key })]))
    const authorize = (key, scope = 'orders:read') => keys.authenticate('Bearer ' + key, scope)
    await expect(authorize(initial.key)).resolves.toEqual(seller)
    await expect(authorize(initial.key, 'orders:write')).rejects.toMatchObject({ status: 403 })
    await expect(keys.rotate(randomUUID(), initial.id)).rejects.toMatchObject({ status: 404 })
    const rotated = await keys.rotate(seller.sellerId, initial.id)
    await expect(authorize(initial.key)).rejects.toMatchObject({ status: 401 })
    await IntegrationKey.updateOne({ _id: initial.id }, { minute: Math.floor(Date.now() / 60000), minuteCount: 90 })
    await expect(authorize(rotated.key)).rejects.toMatchObject({ status: 429 })
    await keys.revoke(seller.sellerId, initial.id)
    await expect(authorize(rotated.key)).rejects.toMatchObject({ status: 401 })
  })

  test('enforces external order uniqueness for a seller and store independently of the HTTP key', async () => {
    const metadata = { source: 'external', integration: { platform: 'generic', storeId: 'store-a', externalOrderId: 'ref-42' } }
    const call = (key, changes = metadata) => orderService.createOrder(order, key, undefined, seller.sellerId, changes)
    const key = 'integration.' + randomUUID()
    const first = await call(key)
    expect(await call(key)).toMatchObject({ replayed: true, order: { id: first.order.id } })
    await expect(call('integration.' + randomUUID())).rejects.toMatchObject({ code: 'EXTERNAL_ORDER_EXISTS' })
    await expect(call('integration.' + randomUUID(), { ...metadata, integration: { ...metadata.integration, storeId: 'store-b' } })).resolves.toMatchObject({ replayed: false })
  })

  test('signs durable outbound deliveries, retries only the failed attempt, and scopes delivery history', async () => {
    const calls = []
    const key = randomBytes(32).toString('base64url')
    const hooks = createOutboundWebhooks(key, {
      resolveEndpoint: async (target) => ({ url: new URL(target) }),
      send: async (_url, body, headers) => {
        calls.push({ body, headers })
        return calls.length === 1 ? 503 : 204
      },
    })
    const { id, secret } = await hooks.create(seller.sellerId, { url: 'https://example.com/hook', events: ['order.created'] })
    const prev = process.env.OUTBOUND_WEBHOOK_KEY
    process.env.OUTBOUND_WEBHOOK_KEY = key
    let stop
    try {
      const created = await orderService.createOrder(order, randomUUID(), undefined, seller.sellerId)
      stop = hooks.start()
      const waitFor = async (condition) => {
        for (let i = 0; i < 50; i++) {
          if (await condition()) return
          await delay(60)
        }
        throw new Error('Webhook outcome was not persisted.')
      }
      await waitFor(async () => (await hooks.history(seller.sellerId, id))[0]?.httpStatus === 503)
      await WebhookDelivery.updateOne({ webhookId: id }, { nextAttemptAt: new Date(0) })
      await waitFor(async () => (await hooks.history(seller.sellerId, id))[0]?.state === 'delivered')
      expect(calls).toHaveLength(2)
      expect(JSON.parse(calls[1].body)).toMatchObject({ orderId: created.order.id, type: 'order.created' })
      const signed = calls[1].headers['X-ShipHub-Timestamp'] + '.' + calls[1].body
      expect(calls[1].headers['X-ShipHub-Signature']).toBe('sha256=' + createHmac('sha256', secret).update(signed).digest('hex'))
      expect(calls[0].headers['X-ShipHub-Event-Id']).toBe(calls[1].headers['X-ShipHub-Event-Id'])
      await expect(hooks.history(randomUUID(), id)).resolves.toEqual([])
    } finally {
      await stop?.()
      if (prev === undefined) delete process.env.OUTBOUND_WEBHOOK_KEY
      else process.env.OUTBOUND_WEBHOOK_KEY = prev
    }
  }, 10_000)

})
