import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import request from 'supertest'
import { carrierCodes, fixtureCatalog } from '../fixtures/carrierCatalog.js'
import { createApp } from '../../app.js'
import { HttpError } from '../../errors.js'
import { createCarrierClient } from '../../services/carrierClient.js'
import { createRateService } from '../../services/rateService.js'
import { createShipmentService } from '../../services/shipmentService.js'
import * as orders from '../../services/orderService.js'

const sellerId = 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a'
const abcCarrier = { id: 'c0a80101-0000-4000-8000-000000000002', code: 'abc_post', name: 'Abc parcel service', hasRateIntegration: true }
const listPermittedCarriers = async () => carrierCodes.map((code) => ({ code, name: code }))
const apiKey = 'e2e-carrier-api-key-01234567890123456789'
const webhookSecret = 'e2e-carrier-webhook-secret-0123456789'
const adminKey = 'e2e-carrier-fault-admin-key-0123456789'
const carrierServerFile = fileURLToPath(new URL('../../../carrier-mock/server.js', import.meta.url))

function createMemoryRepositories() {
  const data = { orders: new Map(), shipments: new Map() }
  let nextOrder = 0
  let nextShipment = 0
  const orderRepository = {
    async findByIdempotencyKey(key, owner) {
      return [...data.orders.values()].find((order) =>
        order.idempotencyKey === key && order.idempotencySellerId === owner) ?? null
    },
    async create(input) {
      const id = `65f1a2b3c4d5e6f7890a${String(++nextOrder).padStart(4, '0')}`
      const order = { _id: id, orderNumber: `SH-2026-${String(nextOrder).padStart(8, '0')}`, status: 'Pending', createdAt: new Date(), ...input }
      data.orders.set(id, order)
      return order
    },
    async findById(id, owner, { includeLabel = false } = {}) {
      const order = data.orders.get(String(id))
      if (!order || (owner && order.sellerId !== owner)) return null
      return includeLabel ? {
        ...order,
        shippingLabelGenerated: [...data.shipments.values()].some((shipment) => shipment.orderId === id),
      } : order
    },
    async updateDetails(id, changes, owner) {
      const order = await this.findById(id, owner)
      if (!order || order.status !== 'Pending' || order.generatedLabel) return null
      if (['origin', 'destination', 'packageCount', 'weightKg'].some((key) => order[key] !== changes[key])) {
        delete order.selectedRate
      }
      return Object.assign(order, changes)
    },
    async reserveLabel(snapshot, token, startedAt) {
      const order = await this.findById(snapshot.id, snapshot.sellerId)
      if (!order || order.labelRequest || order.status !== 'Pending' || order.generatedLabel) return null
      order.labelRequest = { token, startedAt }
      return order
    },
    async releaseLabel(id, token) {
      const order = await this.findById(id)
      if (order?.labelRequest?.token === token) delete order.labelRequest
    },
    async saveGeneratedLabel(snapshot, generatedLabel, token) {
      const order = await this.findById(snapshot.id, snapshot.sellerId)
      if (!order || order.status !== 'Pending' || order.generatedLabel ||
        order.selectedRate?.rateId !== snapshot.selectedRate.rateId ||
        order.customerName !== snapshot.customerName) return null
      if (token && order.labelRequest?.token !== token) return null
      delete order.labelRequest
      return Object.assign(order, { generatedLabel })
    },
    async selectRate(id, owner, selectedRate) {
      const order = await this.findById(id, owner)
      if (!order || order.status !== 'Pending') return null
      order.selectedRate = selectedRate
      return order
    },
    async updateStatus(id, status, owner, previousStatus) {
      const order = await this.findById(id, owner)
      if (!order || (previousStatus && order.status !== previousStatus)) return null
      order.status = status
      return order
    },
  }
  const shipmentRepository = {
    async findByOrder(orderId, owner) {
      return [...data.shipments.values()].find((item) => item.orderId === orderId && item.sellerId === owner) ?? null
    },
    async findByTrackingNumber(trackingNumber) {
      return [...data.shipments.values()].find((item) => item.trackingNumber === trackingNumber) ?? null
    },
    async create(input) {
      const shipment = { _id: `65f1a2b3c4d5e6f7890b${String(++nextShipment).padStart(4, '0')}`, createdAt: new Date(), updatedAt: new Date(), ...input }
      data.shipments.set(shipment._id, shipment)
      return shipment
    },
    async markManifested(id, manifestReference, manifestCreatedAt, event) {
      const shipment = data.shipments.get(String(id))
      if (!shipment || shipment.status !== 'LabelCreated' || shipment.manifestReference) return null
      shipment.events.push(event)
      return Object.assign(shipment, { manifestReference, manifestCreatedAt, status: 'Manifested' })
    },
    async applyEvent(id, allowed, event) {
      const shipment = data.shipments.get(String(id))
      if (!shipment) return null
      if (shipment.events.some((item) => item.eventId === event.eventId)) return { shipment, duplicate: true }
      if (!allowed.includes(shipment.status)) return null
      shipment.status = event.status
      shipment.events.push(event)
      shipment.updatedAt = new Date()
      return { shipment, duplicate: false }
    },
    async applyCarrierEvent(trackingNumber, carrierCode, allowed, event) {
      const shipment = await this.findByTrackingNumber(trackingNumber)
      if (!shipment || shipment.carrierCode !== carrierCode) return null
      return (await this.applyEvent(shipment._id, allowed, event)) ?? { shipment, rejected: true }
    },
  }
  return { data, orderRepository, shipmentRepository }
}

async function waitForHealth(url, child, getLogs) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Carrier exited early: ${getLogs()}`)
    try {
      if ((await fetch(`${url}/health`)).ok) return
    } catch {
      // The child may still be binding its listener.
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Carrier failed to become healthy: ${getLogs()}`)
}

async function getFreePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

describe('shipping workflow with the real mock carrier', () => {
  let apiServer
  let carrier
  let carrierBase
  let app
  let appWithoutCarrier
  let stores
  let shipmentService
  const queuedEvents = []
  let carrierLogs = ''

  beforeAll(async () => {
    stores = createMemoryRepositories()
    const orderService = {
      ...orders,
      createOrder: (input, key, _repository, owner) => orders.createOrder(input, key, stores.orderRepository, owner),
      getOrder: (id, _repository, owner) => orders.getOrder(id, stores.orderRepository, owner),
      selectOrderRate: (id, selected, owner, _repository, snapshot) =>
        orders.selectOrderRate(id, selected, owner, stores.orderRepository, snapshot),
      getOrderForLabel: (id, owner) => orders.getOrderForLabel(id, owner, stores.orderRepository),
      reserveLabel: (order) => orders.reserveLabel(order, stores.orderRepository),
      releaseLabel: (id, token) => orders.releaseLabel(id, token, stores.orderRepository),
      saveGeneratedLabel: (order, label, _repository, token) => orders.saveGeneratedLabel(order, label, stores.orderRepository, token),
      updateOrder: (id, input, _repository, owner) => orders.updateOrder(id, input, stores.orderRepository, owner),
      updateOrderStatus: (id, input, _repository, owner) => orders.updateOrderStatus(id, input, stores.orderRepository, owner),
    }
    const sink = createServer()
    apiServer = sink
    const carrierClient = createCarrierClient({ baseUrl: 'http://127.0.0.1:1', apiKey })
    shipmentService = createShipmentService({ orderService, carrierClient, repository: stores.shipmentRepository, listPermittedCarriers })
    const authService = {
      async authenticate(header) {
        if (header === 'Bearer admin-token') return { role: 'admin', sellerId: null }
        if (header === 'Bearer seller-token') return { role: 'seller', sellerId }
        if (header === 'Bearer other-seller-token') {
          return { role: 'seller', sellerId: 'c0a80101-0000-4000-8000-000000000001' }
        }
        throw new HttpError(401, 'UNAUTHORIZED', 'Unauthorized')
      },
    }
    const referenceService = {
      getSeller: async () => ({ isActive: true }),
      getCarrier: async (id) => {
        expect(id).toBe(abcCarrier.id)
        return abcCarrier
      },
    }
    const baseRates = fixtureCatalog(referenceService)
    const rateService = createRateService({ orderService, carrierClient, listPermittedCarriers, baseRates })
    appWithoutCarrier = createApp({
      orderService,
      referenceService,
      userService: { getSellerAccount: async () => ({ isActive: true }) },
      authService,
      baseRates,
      rateService,
      shipmentService,
      carrierWebhookSecret: webhookSecret,
      enqueueCarrierEvent: async (event, carrierCode, correlationId) => {
        queuedEvents.push({ event, carrierCode, correlationId })
        return { messageId: `message-${queuedEvents.length}` }
      },
    })
    await new Promise((resolve) => sink.listen(0, '127.0.0.1', resolve))
    const apiBase = `http://127.0.0.1:${sink.address().port}`
    carrier = spawn(process.execPath, [carrierServerFile], {
      env: {
        PATH: process.env.PATH,
        PORT: String(await getFreePort()),
        HOST: '127.0.0.1',
        LOG_LEVEL: 'info',
        OTEL_TRACES_EXPORTER: 'none',
        CARRIER_MOCK_API_KEY: apiKey,
        CARRIER_WEBHOOK_SECRET: webhookSecret,
        SHIPHUB_WEBHOOK_URL: `${apiBase}/api/v1/webhooks/carriers`,
        CARRIER_FAULTS_ENABLED: 'true',
        CARRIER_FAULT_ADMIN_KEY: adminKey,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    carrier.stdout.on('data', (chunk) => { stdout += chunk })
    carrier.stderr.on('data', (chunk) => { carrierLogs += chunk })
    const discovered = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Carrier did not announce its port: ${carrierLogs}`)), 5000)
      const poll = () => {
        const match = stdout.match(/Mock carrier service listening at http:\/\/127\.0\.0\.1:(\d+)/)
        if (match) { clearTimeout(timeout); resolve(Number(match[1])); return }
        if (carrier.exitCode !== null) { clearTimeout(timeout); reject(new Error(`Carrier exited: ${carrierLogs}`)); return }
        setTimeout(poll, 20)
      }
      poll()
    })
    carrierBase = `http://127.0.0.1:${discovered}`
    await waitForHealth(carrierBase, carrier, () => carrierLogs)
    const liveClient = createCarrierClient({ baseUrl: carrierBase, apiKey })
    shipmentService = createShipmentService({ orderService, carrierClient: liveClient, repository: stores.shipmentRepository, listPermittedCarriers })
    app = createApp({
      orderService,
      referenceService,
      userService: { getSellerAccount: async () => ({ isActive: true }) },
      authService,
      baseRates,
      rateService: createRateService({ orderService, carrierClient: liveClient, listPermittedCarriers, baseRates }),
      shipmentService,
      carrierWebhookSecret: webhookSecret,
      enqueueCarrierEvent: async (event, carrierCode, correlationId) => {
        queuedEvents.push({ event, carrierCode, correlationId })
        return { messageId: `message-${queuedEvents.length}` }
      },
    })
    // Replace the temporary listener handler with the app while retaining its ephemeral port.
    apiServer.close()
    apiServer = createServer(app)
    await new Promise((resolve) => apiServer.listen(Number(new URL(apiBase).port), '127.0.0.1', resolve))
  }, 30_000)

  afterAll(async () => {
    if (carrier && carrier.exitCode === null && carrier.signalCode === null) {
      const exited = once(carrier, 'exit')
      carrier.kill('SIGTERM')
      await exited
    }
    if (apiServer?.listening) await new Promise((resolve) => apiServer.close(resolve))
  })

  test('loads the registered carrier rate card for admins with no live carrier connection', async () => {
    const path = `/api/v1/carriers/${abcCarrier.id}/rate-card`
    await request(appWithoutCarrier).get(path).expect(401)
    await request(appWithoutCarrier).get(path).set('Authorization', 'Bearer seller-token').expect(403)
    const response = await request(appWithoutCarrier).get(path).set('Authorization', 'Bearer admin-token').expect(200)
    expect(response.body.data).toEqual({
      code: 'abc_post', name: 'Abc parcel service', serviceName: 'Priority', currency: 'USD',
      basePrice: 15, pricePerKg: 3, volumetricFactor: 0.1, deliveryDays: 2, maximumWeightKg: 100,
    })
  })

  test('creates, rates, labels, previews a manifest, and applies signed carrier tracking', async () => {
    const created = await request(app)
      .post('/api/v1/orders')
      .set('Authorization', 'Bearer admin-token')
      .set('Idempotency-Key', 'e2e-order-001')
      .send({ sellerId, customerName: 'E2E Goods', origin: 'Austin, TX', destination: 'Dallas, TX', shipmentDate: '2026-12-10', estimatedDelivery: '2026-12-12', packageCount: 1, weightKg: 2 })
    expect(created.status).toBe(201)
    expect(created.body.status).toBe('Pending')

    const dims = { lengthCm: 30, widthCm: 20, heightCm: 10 }
    const quotes = await request(app).post(`/api/v1/orders/${created.body.id}/rates`).set('Authorization', 'Bearer seller-token').send({ dimensions: dims })
    expect(quotes.status).toBe(200)
    expect(quotes.body.data.length).toBeGreaterThan(0)
    const selected = await request(app).post(`/api/v1/orders/${created.body.id}/rate`).set('Authorization', 'Bearer seller-token').send({ rateId: quotes.body.data[0].rateId, dimensions: dims })
    expect(selected.status).toBe(200)
    expect(selected.body.selectedRate.rateId).toBe(quotes.body.data[0].rateId)

    const label = await request(app).post(`/api/v1/orders/${created.body.id}/shipments/labels`).set('Authorization', 'Bearer seller-token').send({})
    expect(label.status).toBe(201)
    expect(label.body.status).toBe('LabelCreated')
    const repeatedLabel = await request(app).post(`/api/v1/orders/${created.body.id}/shipments/labels`).set('Authorization', 'Bearer seller-token').send({})
    expect(repeatedLabel.status).toBe(200)
    expect(repeatedLabel.body.trackingNumber).toBe(label.body.trackingNumber)

    const previewPath = `/api/v1/orders/${created.body.id}/shipment/documents/manifest?format=preview`
    const missing = await request(app).get(previewPath).set('Authorization', 'Bearer seller-token').expect(404)
    expect(missing.body.error.code).toBe('DOCUMENT_NOT_FOUND')
    const manifest = await request(app).post(`/api/v1/orders/${created.body.id}/shipments/manifest`)
      .set('Authorization', 'Bearer seller-token').expect(201)
    const preview = await request(app).get(previewPath).set('Authorization', 'Bearer seller-token')
      .expect('Cache-Control', 'private, no-store').expect(200)
    expect(preview.body).toEqual({
      manifestReference: manifest.body.manifestReference,
      createdAt: manifest.body.manifestCreatedAt,
      trackingNumber: label.body.trackingNumber,
      carrierCode: label.body.carrierCode,
    })
    await request(app).get(previewPath).set('Authorization', 'Bearer other-seller-token').expect(404)

    const delivered = await fetch(`${carrierBase}/events`, {
      method: 'POST',
      headers: { 'X-Api-Key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ carrierCode: label.body.carrierCode, trackingNumber: label.body.trackingNumber, eventType: 'PICKED_UP' }),
    })
    expect(delivered.status).toBe(202)
    for (let i = 0; i < 30 && queuedEvents.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 50))
    const queued = queuedEvents.shift()
    expect(queued.event.trackingNumber).toBe(label.body.trackingNumber)
    await shipmentService.processCarrierEvent(queued.event, queued.carrierCode)
    let tracked
    for (let i = 0; i < 30; i += 1) {
      tracked = await request(app).get(`/api/v1/orders/${created.body.id}/shipment`).set('Authorization', 'Bearer seller-token')
      if (tracked.body.status === 'PickedUp') break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(tracked.body.status).toBe('PickedUp')
    expect(stores.data.orders.get(created.body.id).status).toBe('In Transit')
    const pickup = tracked.body.events.find(({ eventType }) => eventType === 'PICKED_UP')
    const event = {
      eventId: pickup.eventId,
      trackingNumber: tracked.body.trackingNumber,
      eventType: pickup.eventType,
      occurredAt: pickup.occurredAt,
    }
    const signature = createHmac('sha256', webhookSecret).update(JSON.stringify(event)).digest('hex')
    const duplicate = await request(app)
      .post(`/api/v1/webhooks/carriers/${label.body.carrierCode}`)
      .set('X-Carrier-Signature', signature)
      .send(event)
    expect(duplicate.status).toBe(202)
    const duplicateMessage = queuedEvents.shift()
    await expect(shipmentService.processCarrierEvent(duplicateMessage.event, duplicateMessage.carrierCode))
      .resolves.toMatchObject({ duplicate: true })

    const invalidEvent = { ...event, eventId: 'invalid-event', eventType: 'TELEPORTED' }
    const invalidSignature = createHmac('sha256', webhookSecret).update(JSON.stringify(invalidEvent)).digest('hex')
    const rejectedEvent = await request(app)
      .post(`/api/v1/webhooks/carriers/${label.body.carrierCode}`)
      .set('X-Carrier-Signature', invalidSignature)
      .send(invalidEvent)
    expect(rejectedEvent.status).toBe(400)
  })

  test('reports real carrier outages and rejects invalid order input', async () => {
    const invalid = await request(app).post('/api/v1/orders').set('Authorization', 'Bearer admin-token').send({ sellerId, customerName: '' })
    expect(invalid.status).toBe(400)
    const pending = await request(app)
      .post('/api/v1/orders')
      .set('Authorization', 'Bearer admin-token')
      .set('Idempotency-Key', 'e2e-outage-order-002')
      .send({ sellerId, customerName: 'Outage Goods', origin: 'Austin, TX', destination: 'Dallas, TX', shipmentDate: '2026-12-10', estimatedDelivery: '2026-12-12', packageCount: 1, weightKg: 2 })
    const order = pending.body
    const faultHeaders = { 'X-Admin-Key': adminKey, 'Content-Type': 'application/json' }
    const addFault = (rule) => fetch(`${carrierBase}/admin/faults`, {
      method: 'POST', headers: faultHeaders, body: JSON.stringify(rule),
    })
    expect((await addFault({ mode: 'unavailable', endpoint: 'rates', carrierCode: 'swiftship' })).status).toBe(201)
    const partial = await request(app).post(`/api/v1/orders/${order.id}/rates`).set('Authorization', 'Bearer seller-token').send({ dimensions: { lengthCm: 30, widthCm: 20, heightCm: 10 } })
    expect(partial.status).toBe(200)
    expect(partial.body.data.map(({ carrierCode }) => carrierCode).sort())
      .toEqual(carrierCodes.filter((code) => code !== 'swiftship').sort())
    expect(partial.body.unavailableCarriers).toEqual([{ carrierCode: 'swiftship', reason: 'unavailable' }])
    await fetch(`${carrierBase}/admin/faults`, { method: 'DELETE', headers: { 'X-Admin-Key': adminKey } })
    for (const carrierCode of carrierCodes) {
      expect((await addFault({ mode: 'unavailable', endpoint: 'rates', carrierCode })).status).toBe(201)
    }
    const dims = { lengthCm: 30, widthCm: 20, heightCm: 10 }
    const noRates = await request(app).post(`/api/v1/orders/${order.id}/rates`).set('Authorization', 'Bearer seller-token').send({ dimensions: dims })
    expect(noRates.status).toBe(503)
    expect(noRates.body.error.code).toBe('ALL_CARRIERS_UNAVAILABLE')
    await fetch(`${carrierBase}/admin/faults`, { method: 'DELETE', headers: { 'X-Admin-Key': adminKey } })

    const quotes = await request(app).post(`/api/v1/orders/${order.id}/rates`).set('Authorization', 'Bearer seller-token').send({ dimensions: dims })
    const selected = await request(app).post(`/api/v1/orders/${order.id}/rate`).set('Authorization', 'Bearer seller-token').send({ rateId: quotes.body.data[0].rateId, dimensions: dims })
    expect(selected.status).toBe(200)
    expect((await addFault({ mode: 'unavailable', endpoint: 'labels' })).status).toBe(201)
    const labelFailure = await request(app).post(`/api/v1/orders/${order.id}/shipments/labels`).set('Authorization', 'Bearer seller-token').send({})
    expect(labelFailure.status).toBe(503)
    const editInput = {
      customerName: 'Updated after carrier failure',
      origin: order.origin,
      destination: order.destination,
      shipmentDate: order.shipmentDate,
      estimatedDelivery: order.estimatedDelivery,
      packageCount: order.packageCount,
      weightKg: order.weightKg,
    }
    const edit = (token, input = editInput) => request(app)
      .put(`/api/v1/orders/${order.id}`).set('Authorization', `Bearer ${token}`).send(input)
    await edit('other-seller-token').expect(404)
    const editAfterFailure = await edit('seller-token').expect(200)
    expect(editAfterFailure.body).toMatchObject({
      customerName: editInput.customerName,
      shippingLabelGenerated: false,
      selectedRate: { rateId: selected.body.selectedRate.rateId },
    })
    const editGraphql = (token) => request(app).post('/graphql').set('Authorization', `Bearer ${token}`).send({
      query: 'mutation Update($id: ID!, $input: CreateOrderInput!) { updateOrder(id: $id, input: $input) { id shippingLabelGenerated } }',
      variables: { id: order.id, input: editInput },
    })
    expect((await editGraphql('seller-token')).body.data.updateOrder.shippingLabelGenerated).toBe(false)
    await fetch(`${carrierBase}/admin/faults`, { method: 'DELETE', headers: { 'X-Admin-Key': adminKey } })
    const recoveredLabel = await request(app).post(`/api/v1/orders/${order.id}/shipments/labels`).set('Authorization', 'Bearer seller-token').send({})
    expect(recoveredLabel.status).toBe(201)
    for (const token of ['seller-token', 'admin-token']) {
      const locked = await edit(token).expect(409)
      expect(locked.body.error).toEqual({
        code: 'ORDER_LABEL_ALREADY_GENERATED',
        message: 'This order cannot be edited because the shipping label has already been generated.',
      })
      expect((await editGraphql(token)).body.errors[0].extensions.code).toBe('ORDER_LABEL_ALREADY_GENERATED')
    }
    const refreshed = await request(app).get(`/api/v1/orders/${order.id}`).set('Authorization', 'Bearer seller-token').expect(200)
    expect(refreshed.body.shippingLabelGenerated).toBe(true)
    const shipment = await request(app).get(`/api/v1/orders/${order.id}/shipment`).set('Authorization', 'Bearer seller-token').expect(200)
    expect(shipment.body.labelReference).toBe(recoveredLabel.body.labelReference)

    const rule = await addFault({ mode: 'unavailable', endpoint: 'rates' })
    expect(rule.status).toBe(201)
    const outage = await request(app).post(`/api/v1/orders/${order.id}/rates`).set('Authorization', 'Bearer seller-token').send({ dimensions: dims })
    expect(outage.status).toBe(503)
    expect(outage.body.error.code).toBe('ALL_CARRIERS_UNAVAILABLE')
    await fetch(`${carrierBase}/admin/faults`, { method: 'DELETE', headers: { 'X-Admin-Key': adminKey } })
  })
})
