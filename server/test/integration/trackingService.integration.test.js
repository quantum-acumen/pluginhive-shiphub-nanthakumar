import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import mongoose from 'mongoose'
import { jest } from '@jest/globals'
import request from 'supertest'
import { createApp } from '../../app.js'
import { createInternalEventsApp } from '../../internalEventsApp.js'
import { createTrackingHttpApp } from '../../../tracking-service/httpApp.js'
import { createTrackingProcessor } from '../../../tracking-service/processor.js'
import { carrierEventKey } from '../../../tracking-service/message.js'
import { configureLogger } from '../../logger.js'
import { createTrackingDatabase } from '../../../tracking-service/db.js'
import { createDocumentStore } from '../../../tracking-service/s3.js'
import { connectMongo, disconnectMongo } from '../../db/mongo.js'
import { Shipment } from '../../models/Shipment.js'
import { createShipmentService } from '../../services/shipmentService.js'
import { startShipmentDocumentOutbox } from '../../services/shipmentDocumentOutbox.js'

const secret = 'tracking-service-internal-secret-for-tests'
const postgresTest = process.env.TEST_DATABASE_URL ? test : test.skip
const mongoTest = process.env.TEST_MONGODB_URI ? test : test.skip

function trackingMessage(overrides = {}) {
  return {
    type: 'carrier.tracking-received',
    version: 1,
    eventId: 'carrier:event-123',
    occurredAt: '2026-12-10T10:00:00.000Z',
    correlationId: 'tracking-event-flow-7',
    payload: {
      carrierCode: 'swiftship',
      event: {
        eventId: 'event-123',
        trackingNumber: 'TRK-123',
        eventType: 'PICKED_UP',
        occurredAt: '2026-12-10T10:00:00.000Z',
      },
    },
    ...overrides,
  }
}

test('Order and Tracking services apply a queued event with the same correlation ID', async () => {
  const publishShipmentUpdate = jest.fn()
  let orderServiceAvailable = false
  const processCarrierEvent = jest.fn(async (event, carrierCode) => {
    if (!orderServiceAvailable) {
      throw Object.assign(new Error('Order Service is temporarily unavailable.'), { status: 503 })
    }
    return {
      shipment: { sellerId: 'seller-1', orderId: 'order-1', status: 'PickedUp' },
      duplicate: false,
      event,
      carrierCode,
    }
  })
  const orderServer = createServer(createInternalEventsApp({
    internalEventSecret: secret,
    publishShipmentUpdate,
    processCarrierEvent,
  }))
  await new Promise((resolve) => orderServer.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${orderServer.address().port}`
  const database = {
    beginEvent: jest.fn(async () => ({ leaseToken: 'lease-1' })),
    finishEvent: jest.fn(async () => {}),
    failEvent: jest.fn(async () => {}),
  }
  const trackingLogs = { info: jest.fn(), error: jest.fn() }
  const apiLog = jest.spyOn(console, 'info').mockImplementation(() => {})
  const apiErrorLog = jest.spyOn(console, 'error').mockImplementation(() => {})
  configureLogger('info')
  const processor = createTrackingProcessor({
    database,
    documentStore: { put: jest.fn() },
    orderServiceInternalUrl: baseUrl,
    internalSecret: secret,
    logger: trackingLogs,
  })
  try {
    const webhook = trackingMessage()
    const eventKey = carrierEventKey(webhook.payload.carrierCode, webhook.payload.event)
    expect((await request(createApp({})).get('/health')).status).toBe(200)
    await expect(processor.process(trackingMessage())).rejects.toThrow('Order Service rejected tracking event (503).')
    expect(database.failEvent).toHaveBeenCalledWith(eventKey, 'lease-1', expect.any(Error))
    orderServiceAvailable = true
    await expect(processor.process(trackingMessage())).resolves.toEqual({ duplicate: false })
    expect(processCarrierEvent).toHaveBeenCalledWith(trackingMessage().payload.event, 'swiftship')
    expect(publishShipmentUpdate).toHaveBeenCalledWith(expect.objectContaining({
      sellerId: 'seller-1', orderId: 'order-1', shipmentStatus: 'PickedUp', eventId: 'event-123',
    }))
    expect(database.finishEvent).toHaveBeenCalledWith(eventKey, 'lease-1')
    expect(trackingLogs.info.mock.calls[0][1].correlationId).toBe('tracking-event-flow-7')
    expect(JSON.parse(apiLog.mock.calls.find(([line]) => line.includes('tracking_applied'))[0]).correlationId).toBe('tracking-event-flow-7')
    expect(JSON.parse(apiErrorLog.mock.calls[0][0]).correlationId).toBe('tracking-event-flow-7')
  } finally {
    apiLog.mockRestore()
    apiErrorLog.mockRestore()
    configureLogger('silent')
    await new Promise((resolve) => orderServer.close(resolve))
  }
})

postgresTest('only the current tracking event lease can complete a delivery', async () => {
  const database = createTrackingDatabase({ connectionString: process.env.TEST_DATABASE_URL })
  const message = trackingMessage({ eventId: randomUUID() })
  try {
    await database.initialize()
    const claims = await Promise.all([database.beginEvent(message), database.beginEvent(message)])
    const [{ leaseToken }] = claims.filter((claim) => claim.leaseToken)
    expect(claims).toEqual(expect.arrayContaining([{ deferred: true }, { leaseToken }]))
    await database.pool.query('UPDATE tracking_events SET lease_until = now() WHERE event_id = $1', [message.eventId])
    const recovered = await database.beginEvent(message)
    expect(recovered.leaseToken).not.toBe(leaseToken)
    await expect(database.finishEvent(message.eventId, leaseToken)).rejects.toThrow('lease was lost')
    await database.failEvent(message.eventId, leaseToken, new Error('stale failure'))
    await database.finishEvent(message.eventId, recovered.leaseToken)
    await expect(database.beginEvent(message)).resolves.toEqual({ completed: true })
  } finally {
    await database.pool.query('DELETE FROM tracking_events WHERE event_id = $1', [message.eventId])
    await database.pool.end()
  }
})

postgresTest('honors completed legacy events only for the same carrier and shipment', async () => {
  const database = createTrackingDatabase({ connectionString: process.env.TEST_DATABASE_URL })
  const original = trackingMessage()
  const event = { ...original.payload.event, eventId: randomUUID() }
  const legacyKey = `carrier:${event.eventId}`
  const first = { ...original, eventId: carrierEventKey('swiftship', event), payload: { carrierCode: 'swiftship', event } }
  const second = { ...first, eventId: carrierEventKey('other', event), payload: { carrierCode: 'other', event } }
  try {
    await database.initialize()
    await database.pool.query(`INSERT INTO tracking_events (event_id, event_type, version, correlation_id, status, payload)
      VALUES ($1, $2, 1, $3, 'completed', $4::jsonb)`, [legacyKey, first.type, first.correlationId, JSON.stringify(first.payload)])
    await expect(database.beginEvent(first)).resolves.toEqual({ completed: true })
    await expect(database.beginEvent(second)).resolves.toEqual({ leaseToken: expect.any(String) })
  } finally {
    try { await database.pool.query('DELETE FROM tracking_events WHERE event_id = ANY($1)', [[legacyKey, first.eventId, second.eventId]]) }
    finally { await database.pool.end() }
  }
})

mongoTest('label and manifest outbox survives a failed publish and sends after a restart', async () => {
  const id = randomUUID()
  const orderId = new mongoose.Types.ObjectId().toString()
  const sellerId = randomUUID()
  const order = { id: orderId, sellerId, status: 'Pending' }
  const document = { trackingNumber: randomUUID(), labelReference: 'LBL-outbox' }
  const shipment = { ...document, id, orderId, sellerId, serviceName: 'Road', rateId: 'rate',
    carrierCode: 'carrier', carrierName: 'Carrier', price: 10, currency: 'INR', status: 'LabelCreated' }
  const publish = jest.fn().mockRejectedValue(new Error('queue unavailable'))
  const service = createShipmentService({ publishTrackingEvent: publish, orderService: {
    getOrder: async () => order, getOrderForLabel: async () => ({ order, generatedLabel: { shipment, document } }),
  } })
  async function until(check) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await check()) return
      await wait(10)
    }
    throw new Error('Outbox did not reach the expected state.')
  }

  let stopOutbox
  try {
    await connectMongo(process.env.TEST_MONGODB_URI)
    await service.createLabel(orderId, sellerId, 'labels-outbox')
    await service.createManifest(orderId, sellerId, 'manifests-outbox')
    expect(publish).not.toHaveBeenCalled()
    stopOutbox = startShipmentDocumentOutbox(publish, { pollMs: 5 })
    await until(() => publish.mock.calls.length === 2)
    await stopOutbox()
    const queued = await Shipment.findOne({ id }).lean()
    expect(queued.labelDocument.message.payload.label).toEqual(document)
    expect(queued.manifestDocument.message.payload.manifest.manifestReference).toBe(queued.manifestReference)

    await Shipment.updateOne({ id }, { $set: { 'labelDocument.nextAttemptAt': new Date(), 'manifestDocument.nextAttemptAt': new Date() } })
    publish.mockResolvedValue(undefined)
    stopOutbox = startShipmentDocumentOutbox(publish, { pollMs: 5 })
    await until(() => Shipment.exists({ id, 'labelDocument.sentAt': { $exists: true }, 'manifestDocument.sentAt': { $exists: true } }))
    await service.createLabel(orderId, sellerId, 'label-replay')
    await service.createManifest(orderId, sellerId, 'manifest-replay')
    expect(await Shipment.findOne({ id }).lean()).toMatchObject({
      labelDocument: { sentAt: expect.any(Date) }, manifestDocument: { sentAt: expect.any(Date) },
    })
    expect(publish).toHaveBeenCalledTimes(4)

    const archived = publish.mock.calls.find(([message]) => message.type === 'shipment.label-created')[0].payload
    const getDocument = jest.fn(async (requestedOrder, type, scope) => {
      expect([requestedOrder, type, scope]).toEqual([archived.orderId, 'label', {
        shipmentId: archived.shipmentId, sellerId: archived.sellerId,
      }])
      return archived.label
    })
    const api = request(createApp({
      shipmentService: service, trackingClient: { getDocument },
      authService: { authenticate: async () => ({ role: 'seller', sellerId }) },
    }))
    const path = `/api/v1/orders/${orderId}/shipment`
    const publicShipment = await api.get(path).expect(200)
    expect(publicShipment.body.id).toBe(String(queued._id))
    expect(publicShipment.body).not.toHaveProperty('documentShipmentId')
    const preview = await api.get(`${path}/documents/label?format=preview`).expect(200)
    expect(preview.body).toEqual(document)
  } finally {
    await stopOutbox?.()
    if (mongoose.connection.readyState === 1) await Shipment.deleteOne({ id })
    await disconnectMongo()
  }
})

test('checks an exact S3 prefix to distinguish a missing object from a denied read', async () => {
  const objectKey = 'orders/order-1/shipments/shipment-1/label.json'
  const denied = Object.assign(new Error('Forbidden'), { $metadata: { httpStatusCode: 403 } })
  const client = { send: jest.fn().mockRejectedValueOnce(denied).mockResolvedValueOnce({ Contents: [{ Key: `${objectKey}.old` }] }) }
  const documents = createDocumentStore({ bucket: 'tracking-documents', client })
  await expect(documents.exists(objectKey)).resolves.toBe(false)
  expect(client.send.mock.calls[1][0].input).toEqual({ Bucket: 'tracking-documents', Prefix: objectKey, MaxKeys: 1 })
  client.send.mockRejectedValueOnce(denied).mockResolvedValueOnce({ Contents: [{ Key: objectKey }] })
  await expect(documents.exists(objectKey)).rejects.toBe(denied)
})

test('Tracking Service uploads label artifacts and exposes only authenticated signed links', async () => {
  const database = {
    beginEvent: jest.fn(async () => ({ leaseToken: 'lease-1' })),
    finishEvent: jest.fn(async () => {}),
    failEvent: jest.fn(async () => {}),
    saveDocument: jest.fn(async () => {}),
    findDocument: jest.fn(async () => ({ object_key: 'orders/order-1/shipments/shipment-1/label.json' })),
    pool: { query: jest.fn(async () => ({ rows: [{ ok: 1 }] })) },
  }
  const documentStore = {
    put: jest.fn(async () => {}),
    exists: jest.fn(async () => true),
    signedUrl: jest.fn(async () => 'https://s3.example.test/presigned-label'),
  }
  const processor = createTrackingProcessor({
    database,
    documentStore,
    orderServiceInternalUrl: 'http://127.0.0.1:4007',
    internalSecret: secret,
    logger: { info() {}, error() {} },
  })
  await processor.process(trackingMessage({
    type: 'shipment.label-created',
    eventId: 'label:shipment-1',
    payload: {
      orderId: 'order-1', sellerId: 'seller-1', shipmentId: 'shipment-1',
      labelReference: 'LBL-1', label: { trackingNumber: 'TRK-1' },
    },
  }))
  expect(documentStore.put).toHaveBeenCalledWith(
    'orders/order-1/shipments/shipment-1/label.json',
    { trackingNumber: 'TRK-1' },
  )
  expect(database.saveDocument).toHaveBeenCalledWith(expect.objectContaining({
    documentType: 'label', orderId: 'order-1', sellerId: 'seller-1',
  }))
  await processor.process(trackingMessage({
    type: 'shipment.manifest-created',
    eventId: 'manifest:shipment-1',
    payload: {
      orderId: 'order-1', sellerId: 'seller-1', shipmentId: 'shipment-1',
      manifestReference: 'MAN-1', manifestCreatedAt: '2026-12-10T10:00:00.000Z',
      manifest: { manifestReference: 'MAN-1' },
    },
  }))
  expect(documentStore.put).toHaveBeenLastCalledWith(
    'orders/order-1/shipments/shipment-1/manifest.json',
    { manifestReference: 'MAN-1' },
  )
  expect(database.saveDocument).toHaveBeenLastCalledWith(expect.objectContaining({
    documentType: 'manifest', orderId: 'order-1', sellerId: 'seller-1', reference: 'MAN-1',
  }))

  const app = createTrackingHttpApp({ database, documentStore, internalSecret: secret })
  expect((await request(app).get('/health')).status).toBe(200)
  expect((await request(app).get('/internal/documents/order-1/label')).status).toBe(401)
  const signed = await request(app)
    .get('/internal/documents/order-1/label')
    .set('X-ShipHub-Internal-Event', secret)
  expect(signed.status).toBe(200)
  expect(signed.headers['cache-control']).toBe('private, no-store')
  expect(signed.body).toEqual({ url: 'https://s3.example.test/presigned-label', expiresIn: 300 })
  documentStore.exists.mockResolvedValueOnce(false)
  await request(app).get('/internal/documents/order-1/label').set('X-ShipHub-Internal-Event', secret).expect(404)
  expect(documentStore.signedUrl).toHaveBeenCalledTimes(1)
  await request(app).get('/internal/documents/order-1/label?shipmentId=shipment-1')
    .set('X-ShipHub-Internal-Event', secret).expect(400)
  await request(app).get('/internal/documents/order-1/label?shipmentId=shipment-1&sellerId=seller-1')
    .set('X-ShipHub-Internal-Event', secret).expect(200)
  expect(database.findDocument).toHaveBeenLastCalledWith('order-1', 'label', { shipmentId: 'shipment-1', sellerId: 'seller-1' })

  const checkStorage = jest.fn().mockRejectedValueOnce(new Error('S3 unavailable')).mockResolvedValueOnce(undefined)
  const readiness = createTrackingHttpApp({ database, documentStore, internalSecret: secret, checkStorage })
  expect((await request(readiness).get('/health/ready').expect(503)).body.dependencies.s3).toBe('unhealthy')
  expect((await request(readiness).get('/health/ready').expect(200)).body.dependencies.s3).toBe('ok')
})
