import { createServer } from 'node:http'
import { jest } from '@jest/globals'
import request from 'supertest'
import { createApp } from '../../app.js'
import { createInternalEventsApp } from '../../internalEventsApp.js'
import { createTrackingHttpApp } from '../../../tracking-service/httpApp.js'
import { createTrackingProcessor } from '../../../tracking-service/processor.js'
import { configureLogger } from '../../logger.js'

const secret = 'tracking-service-internal-secret-for-tests'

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
    beginEvent: jest.fn(async () => ({ completed: false })),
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
    expect((await request(createApp({})).get('/health')).status).toBe(200)
    await expect(processor.process(trackingMessage())).rejects.toThrow('Order Service rejected tracking event (503).')
    expect(database.failEvent).toHaveBeenCalledWith('carrier:event-123', expect.any(Error))
    orderServiceAvailable = true
    await expect(processor.process(trackingMessage())).resolves.toEqual({ duplicate: false })
    expect(processCarrierEvent).toHaveBeenCalledWith(trackingMessage().payload.event, 'swiftship')
    expect(publishShipmentUpdate).toHaveBeenCalledWith(expect.objectContaining({
      sellerId: 'seller-1', orderId: 'order-1', shipmentStatus: 'PickedUp', eventId: 'event-123',
    }))
    expect(database.finishEvent).toHaveBeenCalledWith('carrier:event-123')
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

test('Tracking Service uploads label artifacts and exposes only authenticated signed links', async () => {
  const database = {
    beginEvent: jest.fn(async () => ({ completed: false })),
    finishEvent: jest.fn(async () => {}),
    failEvent: jest.fn(async () => {}),
    saveDocument: jest.fn(async () => {}),
    findDocument: jest.fn(async () => ({ object_key: 'orders/order-1/shipments/shipment-1/label.json' })),
    pool: { query: jest.fn(async () => ({ rows: [{ ok: 1 }] })) },
  }
  const documentStore = {
    put: jest.fn(async () => {}),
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
  expect(signed.body).toEqual({ url: 'https://s3.example.test/presigned-label', expiresIn: 300 })
})
