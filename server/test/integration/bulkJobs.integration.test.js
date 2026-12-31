import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import mongoose from 'mongoose'
import request from 'supertest'
import { CreateQueueCommand, DeleteQueueCommand, SQSClient } from '@aws-sdk/client-sqs'
import { createApp } from '../../app.js'
import { connectMongo, disconnectMongo } from '../../db/mongo.js'
import { BulkJob } from '../../models/BulkJob.js'
import { Order } from '../../models/Order.js'
import { Shipment } from '../../models/Shipment.js'
import { Product } from '../../models/Product.js'
import { setTimeout as delay } from 'node:timers/promises'
import { WebhookSubscription, WebhookDelivery } from '../../models/OutboundWebhook.js'
import { createOutboundWebhooks } from '../../services/outboundWebhooks.js'
import { IntegrationKey } from '../../models/IntegrationKey.js'
import { createBulkJobs } from '../../services/bulkJobs.js'
import { createShipmentService } from '../../services/shipmentService.js'
import { createRateService } from '../../services/rateService.js'
import { createLocationService } from '../../services/locations.js'
import { createMockLabel } from '../../../carrier-mock/rates.js'
import { carrierCodes, fixtureCatalog } from '../fixtures/carrierCatalog.js'
import { createIntegrationKeys } from '../../services/integrationKeys.js'
import * as orderService from '../../services/orderService.js'
import { orderRepository } from '../../repositories/orderRepository.js'
import { HttpError } from '../../errors.js'
import { startBulkQueues } from '../../queue/bulkQueue.js'

const integration = process.env.TEST_MONGODB_URI ? describe : describe.skip
const seller = { role: 'seller', sellerId: randomUUID() }
const secondSeller = { role: 'seller', sellerId: randomUUID() }
const references = {
  referenceService: { getSeller: async () => ({ isActive: true }) },
  userService: { getSellerAccount: async () => ({ isActive: true }) },
}
const order = { customerName: 'River', origin: 'Chennai', destination: 'Delhi',
  shipmentDate: '2027-01-03', estimatedDelivery: '2027-01-04', weightKg: 5, packageCount: 1 }
const csv = (...names) => ({
  format: 'csv',
  content: ['customerName,origin,destination,shipmentDate,estimatedDelivery,weightKg,packageCount',
    ...names.map((name) => [name, order.origin, order.destination, order.shipmentDate, order.estimatedDelivery, 5, 1].join(','))].join('\n'),
})

integration('bulk jobs and integration keys with MongoDB', () => {
  beforeAll(() => connectMongo(process.env.TEST_MONGODB_URI))
  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      const sellers = { $in: [seller.sellerId, secondSeller.sellerId] }
      await Promise.all([Order.deleteMany({ $or: [{ sellerId: sellers }, { idempotencySellerId: sellers }] }),
        BulkJob.deleteMany({ sellerId: sellers }), Shipment.deleteMany({ sellerId: seller.sellerId }),
        IntegrationKey.deleteMany({ sellerId: seller.sellerId }), Product.deleteMany({ sellerId: sellers }), WebhookSubscription.deleteMany({ sellerId: seller.sellerId }),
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

  test('reports invalid PIN codes and city mismatches per bulk row before contacting carriers', async () => {
    const product = await Product.create({ sellerId: seller.sellerId, name: 'Postal test', category: 'Packaging' })
    const address = { name: 'Recipient', street: 'Main Street', city: 'Chennai', region: 'Tamil Nadu', countryCode: 'IN', postalCode: '600001' }
    const draft = { ...order, senderAddress: address, receiverAddress: address, productId: String(product._id), productQuantity: 1,
      dimensions: { lengthCm: 20, widthCm: 15, heightCm: 10 } }
    const locations = createLocationService({ postalLocations: async () => [{ stateId: 1, state: 'Tamil Nadu', city: 'Chennai', locality: 'Chennai GPO' }] })
    const rateService = createRateService({ locations, listPermittedCarriers: async () => { throw new Error('Carrier should not be called') } })
    const jobs = tools({ rateService })
    const rows = [{ ...draft, receiverAddress: { ...address, postalCode: '60001' } },
      { ...draft, receiverAddress: { ...address, city: 'Madurai' } }]
    const job = await jobs.create('import', seller, { format: 'json', content: JSON.stringify(rows) }, randomUUID())
    await jobs.process('import', { jobId: job.jobId, generation: 1 }, async () => {})
    await expect(jobs.get('import', job.jobId, seller)).resolves.toMatchObject({ rows: [
      { state: 'invalid', code: 'INVALID_PINCODE' }, { state: 'invalid', code: 'PINCODE_MISMATCH' },
    ] })
  })

  test('accepts one concurrent CSV upload per seller and replays the winning request key', async () => {
    const bulkJobs = tools()
    const api = request(createApp({ ...references, orderService, bulkJobs, authService: {
      authenticate: async (header) => header === 'Bearer other' ? secondSeller : seller,
    } }))
    const submit = (key, filename, role = 'seller') => api.post('/api/v1/orders/bulk')
      .set('Authorization', 'Bearer ' + role).set('Idempotency-Key', key)
      .send({ ...csv('File identity'), filename, dryRun: false })
    const keys = [randomUUID(), randomUUID()]
    const results = await Promise.all(keys.map((key, index) => submit(key, index + '.csv')))
    expect(results.map(({ status }) => status).sort()).toEqual([202, 409])
    const winner = results.findIndex(({ status }) => status === 202)
    const jobId = results[winner].body.jobId
    expect(results[1 - winner].body.error).toEqual({
      code: 'DUPLICATE_BULK_UPLOAD',
      message: 'This file has already been uploaded. Please upload a different file.',
    })
    const replay = await submit(keys[winner], 'renamed.csv').expect(202)
    expect(replay.body.jobId).toBe(jobId)
    const other = await submit(randomUUID(), 'renamed.csv', 'other').expect(202)
    await Promise.all([jobId, other.body.jobId].map((id) => bulkJobs.process('import', { jobId: id, generation: 1 }, async () => {})))
    expect(await Order.countDocuments({ customerName: 'File identity', sellerId: { $in: [seller.sellerId, secondSeller.sellerId] } })).toBe(2)
  })

  test('reports duplicate rows during validation and catches concurrent inserts across modified CSVs', async () => {
    let arrive
    let competingRows = 0
    const ready = new Promise((resolve) => { arrive = resolve })
    const jobs = tools({ orderService: {
      async createOrder(input, ...args) {
        if (input.customerName === 'Shared row') {
          if (++competingRows === 2) arrive()
          await ready
        }
        return orderService.createOrder(input, ...args)
      },
    } })
    const first = await jobs.create('import', seller, csv('Shared row', '" Shared row "', 'First-only row'), randomUUID())
    await jobs.process('import', { jobId: first.jobId, generation: 1 }, async () => {})
    await expect(jobs.get('import', first.jobId, seller)).resolves.toMatchObject({
      canConfirm: true, successful: 2, failed: 1,
      rows: [{ state: 'valid' }, { state: 'invalid', code: 'DUPLICATE_IMPORT_ROW' }, { state: 'valid' }],
    })
    await jobs.restart('import', first.jobId, seller, true)
    const second = await jobs.create('import', seller, { ...csv('Shared row', 'Second-only row'), dryRun: false }, randomUUID())
    await Promise.all([
      jobs.process('import', { jobId: first.jobId, generation: 2 }, async () => {}),
      jobs.process('import', { jobId: second.jobId, generation: 1 }, async () => {}),
    ])
    expect(await Order.countDocuments({ sellerId: seller.sellerId, customerName: { $in: ['Shared row', 'First-only row', 'Second-only row'] } })).toBe(3)
    const [firstResult, secondResult] = await Promise.all([first, second].map(({ jobId }) => jobs.get('import', jobId, seller)))
    expect(firstResult.successful + secondResult.successful).toBe(3)
    expect([firstResult.rows[0], secondResult.rows[0]].map(({ state }) => state).sort()).toEqual(['invalid', 'succeeded'])
    const modified = csv('Third-only row', 'Shared row')
    const reordered = await jobs.create('import', seller, {
      ...modified, content: modified.content.replaceAll('\n', '\r\n').replaceAll(',5,1', ',5.0,1'), dryRun: false,
    }, randomUUID())
    await jobs.process('import', { jobId: reordered.jobId, generation: 1 }, async () => {})
    await expect(jobs.get('import', reordered.jobId, seller)).resolves.toMatchObject({
      rows: [{ state: 'succeeded' }, { state: 'invalid', code: 'DUPLICATE_IMPORT_ROW' }],
    })
  })

  test('retries a failed CSV job and recovers a row committed before its result was saved', async () => {
    let fail = true
    const calls = []
    const jobs = tools({ orderService: {
      async createOrder(input, ...args) {
        calls.push(input.customerName)
        if (input.customerName === 'Retry row' && fail) throw new Error('Temporary database error')
        const created = await orderService.createOrder(input, ...args)
        if (input.customerName === 'Committed row') throw new Error('Write response lost')
        return created
      },
    } })
    const payload = { ...csv('Committed row', 'Retry row'), dryRun: false }
    const { jobId } = await jobs.create('import', seller, payload, randomUUID())
    await jobs.process('import', { jobId, generation: 1 }, async () => {})
    await expect(jobs.get('import', jobId, seller)).resolves.toMatchObject({ successful: 1, failed: 1 })
    fail = false
    await jobs.restart('import', jobId, seller)
    await jobs.process('import', { jobId, generation: 2 }, async () => {})
    await expect(jobs.get('import', jobId, seller)).resolves.toMatchObject({ successful: 2, failed: 0 })
    expect(calls.filter((name) => name === 'Committed row')).toHaveLength(1)
    expect(await Order.countDocuments({ sellerId: seller.sellerId, customerName: { $in: ['Committed row', 'Retry row'] } })).toBe(2)
  })

  test('detects earlier imported orders whose rows have no CSV hash', async () => {
    const customerName = 'Legacy CSV row'
    await orderService.createOrder({ ...order, customerName }, 'bulk.' + new mongoose.Types.ObjectId() + '.0',
      undefined, seller.sellerId, { source: 'import' })
    const jobs = tools()
    const { jobId } = await jobs.create('import', seller, { ...csv(customerName), dryRun: false }, randomUUID())
    await jobs.process('import', { jobId, generation: 1 }, async () => {})
    await expect(jobs.get('import', jobId, seller)).resolves.toMatchObject({
      rows: [{ state: 'invalid', code: 'DUPLICATE_IMPORT_ROW' }],
    })
    expect(await Order.countDocuments({ sellerId: seller.sellerId, customerName })).toBe(1)
  })

  test('allows a fresh upload after the original CSV object becomes unavailable', async () => {
    const objects = new Map()
    const jobs = tools({ s3: { async send({ input }) {
      if (input.Body) objects.set(input.Key, input.Body)
      if (!objects.has(input.Key)) throw Object.assign(new Error('Expired upload'), { name: 'NoSuchKey' })
      return { Body: { transformToString: async () => objects.get(input.Key) } }
    } } })
    const payload = { ...csv('Expired CSV row'), dryRun: false }
    const first = await jobs.create('import', seller, payload, randomUUID())
    objects.clear()
    await jobs.process('import', { jobId: first.jobId, generation: 1 }, async () => {})
    await expect(jobs.get('import', first.jobId, seller)).resolves.toMatchObject({
      status: 'Failed', rows: [{ code: 'UPLOAD_UNAVAILABLE' }],
    })
    const second = await jobs.create('import', seller, payload, randomUUID())
    await jobs.process('import', { jobId: second.jobId, generation: 1 }, async () => {})
    await expect(jobs.get('import', second.jobId, seller)).resolves.toMatchObject({ successful: 1 })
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

  test('scopes bulk label requests and stages tracking documents without waiting for SQS', async () => {
    const createOrder = async () => (await orderService.createOrder(order, randomUUID(), undefined, seller.sellerId)).order
    const [ready, missingRate] = await Promise.all([createOrder(), createOrder()])
    const selectedRate = { rateId: 'rate-1', carrierCode: 'test', carrierName: 'Test Carrier', serviceName: 'Ground',
      price: 12, currency: 'INR', estimatedDeliveryDays: 2, dimensions: { lengthCm: 20, widthCm: 15, heightCm: 10 } }
    await orderService.selectOrderRate(ready.id, selectedRate, seller.sellerId)

    let purchases = 0
    const shipmentService = createShipmentService({
      orderService,
      listPermittedCarriers: async () => [{ code: selectedRate.carrierCode }],
      carrierClient: { async createLabel() {
        purchases++
        return { ...selectedRate, trackingNumber: randomUUID(), labelReference: randomUUID() }
      } },
      publishTrackingEvent: async () => { throw new Error('Queue unavailable') },
    })
    const bulkJobs = tools({ shipmentService })
    const otherSeller = { role: 'seller', sellerId: randomUUID() }
    const app = createApp({ ...references, orderService, shipmentService, bulkJobs, authService: {
      async authenticate(header) {
        if (header === 'Bearer admin') return { role: 'admin' }
        if (header === 'Bearer seller') return seller
        if (header === 'Bearer other') return otherSeller
        throw new HttpError(401, 'UNAUTHORIZED', 'Unauthorized')
      },
    } })
    const api = request(app)
    const path = '/api/v1/orders/labels/bulk'
    const payload = { orderIds: [ready.id, missingRate.id] }
    const submit = (role, body, key = randomUUID()) => api.post(path).set('Authorization', `Bearer ${role}`)
      .set('Idempotency-Key', key).send(body)
    await submit('admin', payload).expect(403)
    await submit('seller', { ...payload, sellerId: otherSeller.sellerId }).expect(403)

    const key = randomUUID()
    const scopedPayload = { ...payload, sellerId: seller.sellerId }
    const { body: { jobId } } = await submit('admin', scopedPayload, key).expect(202)
    const jobPath = `${path}/${jobId}`
    await api.get(jobPath).set('Authorization', 'Bearer other').expect(404)
    await api.post(`${jobPath}/retry`).set('Authorization', 'Bearer other').expect(404)
    await bulkJobs.process('labels', { jobId, generation: 1 }, async () => {})
    const first = await submit('admin', scopedPayload, key).expect(202)
    expect(first.body).toMatchObject({ jobId, status: 'Completed with errors', successful: 1, failed: 1 })
    expect(first.body.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ orderId: ready.id, state: 'succeeded' }),
      expect.objectContaining({ orderId: missingRate.id, state: 'invalid', code: 'RATE_SELECTION_REQUIRED' }),
    ]))

    const saved = await Shipment.findOne({ orderId: ready.id }).lean()
    expect(saved.labelDocument.message.payload.orderId).toBe(ready.id)
    await shipmentService.createLabel(ready.id, seller.sellerId)
    expect(purchases).toBe(1)
    expect(await Shipment.countDocuments({ orderId: ready.id })).toBe(1)
  })

  const labelTransports = ['worker', ...(process.env.TEST_BULK_SQS_ENDPOINT ? ['SQS'] : [])]
  test.each(labelTransports)('uses confirmed dimensions to quote and label a legacy order through the %s', async (transport) => {
    const { order: legacy } = await orderService.createOrder(order, randomUUID(), undefined, seller.sellerId)
    const dimensions = { lengthCm: 30, widthCm: 20, heightCm: 10 }
    const listPermittedCarriers = async () => [{ code: carrierCodes[0], name: 'Test Carrier' }]
    const carrierClient = {
      checkCarrierAvailability: async () => {},
      createLabel: async (input) => {
        expect(input.dimensions).toEqual(dimensions)
        return createMockLabel(input)
      },
    }
    const rateService = createRateService({ orderService, listPermittedCarriers, carrierClient, baseRates: fixtureCatalog() })
    const shipmentService = createShipmentService({ orderService, listPermittedCarriers, carrierClient,
      validateSelectedRate: rateService.validateForLabel })
    const jobs = tools({ rateService, shipmentService })
    const key = randomUUID()
    const payload = { orderIds: [legacy.id], policy: 'cheapest' }
    const missing = await jobs.create('labels', seller, payload, randomUUID())
    await jobs.process('labels', { jobId: missing.jobId, generation: 1 }, async () => {})
    expect(await jobs.get('labels', missing.jobId, seller)).toMatchObject({
      status: 'Failed', rows: [{ code: 'PACKAGE_DIMENSIONS_REQUIRED' }],
    })

    const job = await jobs.create('labels', seller, { ...payload, dimensionsByOrder: { [legacy.id]: dimensions } }, key)
    await expect(jobs.create('labels', seller, {
      ...payload, dimensionsByOrder: { [legacy.id]: { ...dimensions, heightCm: 11 } },
    }, key)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
    if (transport === 'SQS') {
      const options = { endpoint: process.env.TEST_BULK_SQS_ENDPOINT, region: 'us-east-1',
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' } }
      const client = new SQSClient(options)
      const { QueueUrl } = await client.send(new CreateQueueCommand({ QueueName: `shiphub-test-${randomUUID()}` }))
      const queueUrl = new URL(new URL(QueueUrl).pathname, options.endpoint).href
      const stop = startBulkQueues({ urls: { labels: queueUrl }, processJob: jobs.process, client: new SQSClient(options) })
      try {
        for (let attempt = 0; attempt < 50; attempt++) {
          if ((await jobs.get('labels', job.jobId, seller)).status === 'Completed') break
          await delay(100)
        }
      } finally {
        await stop()
        await client.send(new DeleteQueueCommand({ QueueUrl: queueUrl }))
        client.destroy()
      }
    } else await jobs.process('labels', { jobId: job.jobId, generation: 1 }, async () => {})
    expect(await jobs.get('labels', job.jobId, seller)).toMatchObject({ status: 'Completed', successful: 1 })
    expect(await shipmentService.getShipment(legacy.id, seller.sellerId)).toMatchObject({ status: 'LabelCreated' })
  }, 15_000)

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
