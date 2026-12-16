import { randomUUID } from 'node:crypto'
import mongoose from 'mongoose'
import request from 'supertest'
import { setTimeout as wait } from 'node:timers/promises'
import { Order } from '../../models/Order.js'
import { OrderStatusView } from '../../models/OrderStatusView.js'
import { applyDashboardEvent, startDashboardProjection } from '../../services/dashboardProjection.js'
import { HttpError } from '../../errors.js'
import { createApp } from '../../app.js'
import * as orderService from '../../services/orderService.js'
import { createPostgresPool, initializePostgres } from '../../db/postgres.js'
import { orderRepository } from '../../repositories/orderRepository.js'
import { shipmentRepository } from '../../repositories/shipmentRepository.js'
import { createReferenceRepository } from '../../repositories/referenceRepository.js'

const runDatabaseIntegration = Boolean(process.env.TEST_MONGODB_URI && process.env.TEST_DATABASE_URL)
const integration = runDatabaseIntegration ? describe : describe.skip

integration('database integration boundaries (dedicated test databases only)', () => {
  let pool
  let references

  beforeAll(async () => {
    await mongoose.connect(process.env.TEST_MONGODB_URI)
    await mongoose.connection.dropDatabase()
    pool = createPostgresPool(process.env.TEST_DATABASE_URL)
    await initializePostgres(pool)
    references = createReferenceRepository(pool)
  })

  afterAll(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
    await pool.end()
  })

  test('persists a MongoDB order and serves it through the authenticated API', async () => {
    const sellerId = randomUUID()
    const idempotencyKey = `db-test-${randomUUID()}`
    const created = await orderService.createOrder({
      customerName: 'Database Integration',
      origin: 'Austin, TX',
      destination: 'Dallas, TX',
      shipmentDate: '2026-12-10',
      estimatedDelivery: '2026-12-12',
      packageCount: 2,
      weightKg: 3.5,
    }, idempotencyKey, orderRepository, sellerId)
    const replay = await orderService.createOrder({
      customerName: 'Database Integration',
      origin: 'Austin, TX',
      destination: 'Dallas, TX',
      shipmentDate: '2026-12-10',
      estimatedDelivery: '2026-12-12',
      packageCount: 2,
      weightKg: 3.5,
    }, idempotencyKey, orderRepository, sellerId)
    const app = createApp({
      orderService,
      referenceService: {},
      userService: {},
      authService: { authenticate: async () => ({ role: 'seller', sellerId }) },
      rateService: {},
      shipmentService: {},
    })
    const response = await request(app)
      .get(`/api/v1/orders/${created.order.id}`)
      .set('Authorization', 'Bearer database-test-token')

    expect(replay.replayed).toBe(true)
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      id: created.order.id,
      customerName: 'Database Integration',
      sellerId,
    })
    expect(await orderRepository.findById(created.order.id, randomUUID())).toBeNull()
  })

  test('filters shipments and validates ranked search hits against current order ownership', async () => {
    const sellerId = randomUUID()
    const otherSellerId = randomUUID()
    const create = (owner) => orderRepository.create({
      sellerId: owner, customerName: 'Rina Chen', productName: 'Compass', origin: 'Austin',
      destination: 'Dallas', packageCount: 1, weightKg: 1,
      shipmentDate: new Date('2026-12-10'), estimatedDelivery: new Date('2026-12-12'),
    })
    const own = await create(sellerId)
    const foreign = await create(otherSellerId)
    const transferred = await create(sellerId)
    const deleted = await create(sellerId)
    await orderRepository.assignSeller(transferred.id, otherSellerId)
    await orderRepository.deleteById(deleted.id)
    const trackingNumber = `TRK-${randomUUID()}`
    await shipmentRepository.create({
      orderId: own._id, sellerId, carrierCode: 'swiftship', carrierName: 'SwiftShip',
      serviceName: 'Ground', rateId: 'RATE-DAY39', price: 8, currency: 'USD',
      trackingNumber, labelReference: 'LBL-DAY39', status: 'LabelCreated',
    })
    const indexedScopes = []
    const app = createApp({
      orderService, referenceService: {}, userService: {}, rateService: {}, shipmentService: {},
      authService: { authenticate: async () => ({ role: 'seller', sellerId }) },
      searchIndex: {
        async search(text, owner) {
          indexedScopes.push([text, owner])
          return [foreign.id, transferred.id, deleted.id, own.id]
        },
      },
    })
    const filters = `carrier=SwiftShip&trackingNumber=${trackingNumber}&status=Pending&dateFrom=2026-12-10&dateTo=2026-12-10`
    const filtered = await request(app).get(`/api/v1/orders/search/orders?${filters}`).expect(200)
    const ranked = await request(app).get(`/search/orders?q=compas&sellerId=${otherSellerId}`).expect(200)
    const combined = await request(app).get(`/api/v1/search/orders?q=compas&${filters}`).expect(200)
    await request(app).get('/search/orders?dateTo=2026-02-30').expect(400)
    for (const response of [filtered, ranked, combined]) {
      expect(response.body).toMatchObject({
        data: [{ id: own.id, productName: 'Compass' }],
        pagination: { totalRecords: 1 },
      })
    }
    expect(indexedScopes).toEqual([['compas', sellerId], ['compas', sellerId]])
  })

  test('serves seller-scoped dashboard rows from the view and applies only newer events', async () => {
    const sellerId = randomUUID()
    const otherSellerId = randomUUID()
    const app = createApp({
      orderService, referenceService: {}, userService: {}, rateService: {}, shipmentService: {},
      authService: {
        async authenticate(header) {
          if (!header) throw new HttpError(401, 'UNAUTHORIZED', 'A valid bearer token is required.')
          if (header === 'Bearer admin') return { role: 'admin' }
          return { role: 'seller', sellerId: header === 'Bearer owner' ? sellerId : otherSellerId }
        },
      },
    })
    const api = request(app)
    const list = (token = 'owner', path = '/dashboard/orders') => api.get(path).set('Authorization', `Bearer ${token}`)
    const create = (customerName) => orderRepository.create({
      sellerId, customerName, origin: 'Austin', destination: 'Dallas', packageCount: 1, weightKg: 1,
      shipmentDate: new Date('2026-12-10'), estimatedDelivery: new Date('2026-12-12'),
    })
    const order = await create('Projected customer')
    const initial = order.toObject()
    expect(initial.dashboardEvent).toBe('OrderCreated')
    expect((await list().expect(200)).body.data).toEqual([])
    await api.get('/dashboard/orders').expect(401)
    await list('admin').expect(403)
    await applyDashboardEvent('order', initial)

    const trackingNumber = `TRK-${randomUUID()}`
    const shipment = (await shipmentRepository.create({
      orderId: order._id, sellerId, carrierCode: 'swiftship', carrierName: 'SwiftShip',
      serviceName: 'Express', rateId: 'RATE-0123456789abcdef', price: 20, currency: 'USD',
      trackingNumber, labelReference: 'LBL-DAY38-TEST', status: 'LabelCreated',
    })).toObject()
    await applyDashboardEvent('shipment', shipment)
    const occurredAt = new Date()
    const event = { eventId: randomUUID(), eventType: 'IN_TRANSIT', status: 'InTransit', occurredAt }
    const { shipment: updated } = await shipmentRepository.applyEvent(shipment._id, ['LabelCreated'], event)
    const updatedOrder = await orderRepository.updateStatus(order._id, 'In Transit', sellerId, 'Pending')
    const late = await shipmentRepository.applyEvent(shipment._id, ['InTransit'], {
      eventId: randomUUID(), eventType: 'EXCEPTION', status: 'Exception',
      occurredAt: new Date(occurredAt.getTime() - 5000),
    })
    expect(late).toMatchObject({ duplicate: true, shipment: { status: 'InTransit' } })
    expect((await list().expect(200)).body.data[0]).toMatchObject({ orderStatus: 'Pending', shipmentStatus: 'LabelCreated' })

    await applyDashboardEvent('shipment', updated)
    await applyDashboardEvent('order', updatedOrder)
    await applyDashboardEvent('order', initial)
    await applyDashboardEvent('shipment', shipment)
    await applyDashboardEvent('shipment', updated)
    const response = await list('owner', '/api/v1/dashboard/orders?customerName=projected&pageSize=1').expect(200)
    expect(response.body).toMatchObject({
      data: [{ id: order.id, orderStatus: 'In Transit', shipmentStatus: 'InTransit', carrierName: 'SwiftShip', trackingNumber }],
      pagination: { totalRecords: 1 },
    })
    expect((await list('other', `/dashboard/orders?sellerId=${sellerId}`).expect(200)).body.data).toEqual([])

    const transferred = await create('Transferred customer')
    await applyDashboardEvent('order', transferred.toObject())
    const reassigned = await orderRepository.assignSeller(transferred.id, otherSellerId)
    expect((await list('owner', '/dashboard/orders?customerName=transferred').expect(200)).body.data).toEqual([])
    await applyDashboardEvent('order', reassigned)
    expect((await list('other').expect(200)).body.data).toMatchObject([{ id: transferred.id }])

    const deleted = await orderRepository.deleteById(transferred.id)
    await applyDashboardEvent('order', deleted)
    await applyDashboardEvent('order', reassigned)
    expect((await list('other').expect(200)).body.data).toEqual([])
    expect(await orderRepository.findById(transferred.id)).toBeNull()
  })

  test('backfills existing orders from MongoDB with the projection worker', async () => {
    const sellerId = randomUUID()
    const order = await Order.create({
      sellerId, customerName: 'Existing order', origin: 'Austin', destination: 'Dallas',
      packageCount: 1, weightKg: 1, shipmentDate: new Date('2026-12-10'), estimatedDelivery: new Date('2026-12-12'),
    })
    const stop = startDashboardProjection({ pollMs: 10 })
    try {
      for (let i = 0; i < 100; i += 1) {
        if ((await Order.findById(order._id).lean())?.dashboardPending === false) break
        await wait(10)
      }
      expect(await OrderStatusView.findById(order._id).lean()).toMatchObject({
        sellerId, orderRevision: 0, orderStatus: 'Pending',
      })
      expect((await Order.findById(order._id).lean()).dashboardPending).toBe(false)
      await OrderStatusView.updateOne({ _id: order._id }, {
        $set: { minimumOrderRevision: 1, ownershipHoldAt: new Date(Date.now() - 60_000) },
      })
      for (let i = 0; i < 100; i += 1) {
        if ((await OrderStatusView.findById(order._id).lean())?.orderRevision === 1) break
        await wait(10)
      }
      const recovered = await OrderStatusView.findById(order._id).lean()
      expect(recovered).toMatchObject({ sellerId, orderRevision: 1 })
      expect(recovered.ownershipHoldAt).toBeUndefined()
    } finally {
      await stop()
    }
  })

  test('persists shipment events once and rejects invalid status transitions', async () => {
    const sellerId = randomUUID()
    const order = await orderRepository.create({
      customerName: 'Shipment Integration',
      origin: 'Austin, TX',
      destination: 'Dallas, TX',
      shipmentDate: new Date('2026-12-10T00:00:00.000Z'),
      estimatedDelivery: new Date('2026-12-12T00:00:00.000Z'),
      packageCount: 1,
      weightKg: 1,
      sellerId,
    })
    const shipment = await shipmentRepository.create({
      orderId: order._id,
      sellerId,
      carrierCode: 'swiftship',
      carrierName: 'SwiftShip',
      serviceName: 'Express',
      rateId: 'RATE-0123456789abcdef',
      price: 20,
      currency: 'USD',
      trackingNumber: `TRK-${randomUUID()}`,
      labelReference: `LBL-${randomUUID()}`,
      status: 'LabelCreated',
      events: [],
    })
    expect((await orderService.getOrder(String(order._id), orderRepository, sellerId)).shippingLabelGenerated).toBe(true)
    await expect(orderService.updateOrder(String(order._id), {}, orderRepository, sellerId))
      .rejects.toMatchObject({ status: 409, code: 'ORDER_LABEL_ALREADY_GENERATED' })
    await expect(orderService.cancelOrder(String(order._id), { role: 'admin', userId: 'admin-test' }))
      .rejects.toMatchObject({ code: 'CARRIER_VOID_UNSUPPORTED' })
    const event = { eventId: randomUUID(), eventType: 'PICKED_UP', status: 'PickedUp', occurredAt: new Date() }
    const first = await shipmentRepository.applyEvent(shipment._id, ['LabelCreated'], event)
    const duplicate = await shipmentRepository.applyEvent(shipment._id, ['LabelCreated'], event)
    const invalidTransition = await shipmentRepository.applyEvent(shipment._id, ['LabelCreated'], { ...event, eventId: randomUUID(), status: 'Delivered' })

    expect(first).toMatchObject({ duplicate: false, shipment: { status: 'PickedUp' } })
    expect(duplicate).toMatchObject({ duplicate: true, shipment: { events: [expect.objectContaining({ eventId: event.eventId })] } })
    expect(invalidTransition).toBeNull()
  })

  test('serializes shipment edits against the persisted carrier label', async () => {
    const sellerId = randomUUID()
    const input = {
      customerName: 'Label Lock',
      origin: 'Austin, TX',
      destination: 'Dallas, TX',
      shipmentDate: '2026-12-10',
      estimatedDelivery: '2026-12-12',
      packageCount: 1,
      weightKg: 2,
    }
    const rate = {
      rateId: 'RATE-0123456789abcdef', carrierCode: 'swiftship', carrierName: 'SwiftShip',
      serviceName: 'Express', price: 20, currency: 'USD', estimatedDeliveryDays: 2,
      dimensions: { lengthCm: 30, widthCm: 20, heightCm: 10 },
    }
    const { order: created } = await orderService.createOrder(input, undefined, orderRepository, sellerId)
    const rated = await orderService.selectOrderRate(created.id, rate, sellerId)
    const editedInput = { ...input, weightKg: 3 }
    const edited = await orderService.updateOrder(created.id, editedInput, orderRepository, sellerId)
    expect(edited.selectedRate).toBeNull()
    const generatedLabel = {
      document: { labelReference: 'LBL-DATABASE-TEST' },
      shipment: { id: randomUUID() },
    }
    await expect(orderService.saveGeneratedLabel(rated, generatedLabel))
      .rejects.toMatchObject({ status: 409, code: 'ORDER_CHANGED_DURING_LABEL' })
    await expect(orderService.selectOrderRate(created.id, rate, sellerId, orderRepository, rated))
      .rejects.toMatchObject({ status: 409 })
    const current = await orderService.selectOrderRate(created.id, rate, sellerId)
    const [label, update] = await Promise.allSettled([
      orderService.saveGeneratedLabel(current, generatedLabel),
      orderService.updateOrder(created.id, { ...editedInput, customerName: 'Concurrent edit' }, orderRepository, sellerId),
    ])
    expect([label.status, update.status].sort()).toEqual(['fulfilled', 'rejected'])
    if (label.status === 'rejected') {
      expect(label.reason.code).toBe('ORDER_CHANGED_DURING_LABEL')
      const snapshot = await orderService.getOrder(created.id)
      await orderService.saveGeneratedLabel(snapshot, generatedLabel)
    } else {
      expect(update.reason.code).toBe('ORDER_LABEL_ALREADY_GENERATED')
    }
    const refreshed = await orderService.getOrder(created.id, orderRepository, sellerId)
    expect(refreshed.shippingLabelGenerated).toBe(true)
    await expect(orderService.updateOrder(created.id, editedInput, orderRepository, sellerId))
      .rejects.toMatchObject({ status: 409, code: 'ORDER_LABEL_ALREADY_GENERATED' })
  })

  test('enforces Admin cancellation and records its audit atomically with the order status', async () => {
    const sellerId = randomUUID()
    const admin = { role: 'admin', userId: 'admin-test' }
    const input = {
      customerName: 'Cancellation Test', origin: 'Austin', destination: 'Dallas',
      shipmentDate: '2026-12-10', estimatedDelivery: '2026-12-12', packageCount: 1, weightKg: 1,
    }
    const { order } = await orderService.createOrder(input, undefined, orderRepository, sellerId)
    const app = createApp({
      orderService, referenceService: {}, userService: {}, rateService: {}, shipmentService: {},
      authService: { authenticate: async (header) => header === 'Bearer admin' ? admin : { role: 'seller', sellerId } },
    })
    const rest = `/api/v1/orders/${order.id}/status`
    await request(app).patch(rest).set('Authorization', 'Bearer seller').send({ status: 'Cancelled' }).expect(403)
    const graphql = await request(app).post('/graphql').set('Authorization', 'Bearer seller').send({
      query: `mutation { updateOrderStatus(id: "${order.id}", status: "Cancelled") { status } }`,
    }).expect(200)
    expect(graphql.body.errors[0].extensions.code).toBe('FORBIDDEN')
    const rated = await orderService.selectOrderRate(order.id, { rateId: 'RATE-0123456789abcdef' }, sellerId)
    const token = await orderService.reserveLabel(rated)
    await expect(orderService.cancelOrder(order.id, admin)).rejects.toMatchObject({ code: 'LABEL_REQUEST_IN_PROGRESS' })
    await orderService.releaseLabel(order.id, token)
    await request(app).patch(rest).set('Authorization', 'Bearer admin').send({ status: 'Cancelled' }).expect(200)
    const current = await orderRepository.findById(order.id)
    expect(current).toMatchObject({
      status: 'Cancelled', cancellation: { cancelledBy: admin.userId, previousStatus: 'Pending', cancelledAt: expect.any(Date) },
    })
    await expect(orderService.reserveLabel(rated)).rejects.toMatchObject({ code: 'LABEL_REQUEST_CONFLICT' })
    await expect(orderService.updateOrder(order.id, input, orderRepository, sellerId))
      .rejects.toMatchObject({ code: 'ORDER_NOT_EDITABLE' })
  })

  test('assigns newly created active carriers to sellers and preserves revocations', async () => {
    const carriers = await references.listCarriers()
    const swiftShip = carriers.find(({ code }) => code === 'swiftship')
    const parcelPost = carriers.find(({ code }) => code === 'parcelpost')
    const newCarrier = await references.createCarrier({
      name: `New Carrier Portal Entry ${randomUUID()}`,
      code: `portal_${randomUUID().slice(0, 8)}`,
      trackingUrlTemplate: 'https://carrier.example/track/{trackingNumber}',
    })
    const profile = { name: 'Carrier Permissions', email: `${randomUUID()}@example.test`, carrierId: swiftShip.id }
    const seller = await references.createSeller(profile, { ids: [swiftShip.id, parcelPost.id, newCarrier.id], assignedBy: 'admin-test' })
    try {
      expect(await references.listPermittedCarriers(seller.id)).toEqual([
        expect.objectContaining({ code: 'parcelpost' }),
        expect.objectContaining({ code: newCarrier.code }),
        expect.objectContaining({ code: 'swiftship' }),
      ])
      await references.updateCarrier(parcelPost.id, { isActive: false })
      expect(await references.listPermittedCarriers(seller.id)).toEqual([
        expect.objectContaining({ code: newCarrier.code }), expect.objectContaining({ code: 'swiftship' }),
      ])
      await references.updateSeller(seller.id, {}, { ids: [], assignedBy: 'admin-test' })
      await expect(references.updateSeller(seller.id, { name: 'Rejected update' }, { ids: [parcelPost.id], assignedBy: 'admin-test' }))
        .rejects.toMatchObject({ code: 'INVALID_CARRIER_ASSIGNMENT' })
      await initializePostgres(pool)
      expect(await references.listPermittedCarriers(seller.id)).toEqual([])
      expect(await references.getSeller(seller.id)).toMatchObject({ name: profile.name, carrierIds: [] })
      const { rows } = await pool.query('SELECT is_active, assigned_by FROM seller_carriers WHERE seller_id = $1', [seller.id])
      expect(rows).toEqual(Array(3).fill({ is_active: false, assigned_by: 'admin-test' }))
      const updated = await references.updateSeller(seller.id, {}, { ids: [newCarrier.id], assignedBy: 'admin-test' })
      expect(updated.carrierIds).toEqual([newCarrier.id])
    } finally {
      await references.updateCarrier(parcelPost.id, { isActive: true })
      await references.deleteSeller(seller.id)
    }
  })

  test('reads and writes PostgreSQL carrier and seller references', async () => {
    const suffix = randomUUID()
    const trackingUrlTemplate = 'https://carrier.example/track/{trackingNumber}'
    const code = `carrier_${suffix.slice(0, 12)}`
    const carrier = await references.createCarrier({
      name: `Carrier ${suffix}`, code, trackingUrlTemplate,
      contactEmail: `carrier-${suffix}@example.test`, phone: '555-0100',
    })
    expect(carrier).toMatchObject({ code, carrierCode: code.toUpperCase(), trackingUrlTemplate })
    const updatedCode = `${code}_new`
    const newTemplate = 'https://carrier.example/find?id={trackingNumber}'
    expect(await references.updateCarrier(carrier.id, { code: updatedCode, trackingUrlTemplate: newTemplate }))
      .toMatchObject({ code: updatedCode, carrierCode: updatedCode.toUpperCase(), trackingUrlTemplate: newTemplate })
    await expect(references.createCarrier({ name: `Duplicate code ${suffix}`, code: updatedCode, trackingUrlTemplate }))
      .rejects.toMatchObject({ code: '23505' })
    const seller = await references.createSeller({ name: `Seller ${suffix}`, email: `seller-${suffix}@example.test`, address: 'Test address', carrierId: carrier.id })
    const fetched = await references.getSeller(seller.id)
    const listed = await references.listCarriers()

    expect(fetched).toMatchObject({ id: seller.id, carrierId: carrier.id, carrierName: carrier.name, isActive: true })
    expect(listed).toEqual(expect.arrayContaining([expect.objectContaining({ id: carrier.id, sellerCount: 1 })]))
    expect(await references.deleteSeller(seller.id)).toBe(true)
    expect(await references.deleteCarrier(carrier.id)).toBe(true)
  })
})
