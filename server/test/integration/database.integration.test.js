import { randomUUID } from 'node:crypto'
import mongoose from 'mongoose'
import request from 'supertest'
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

  test('reads and writes PostgreSQL carrier and seller references', async () => {
    const suffix = randomUUID()
    const carrier = await references.createCarrier({ name: `Carrier ${suffix}`, contactEmail: `carrier-${suffix}@example.test`, phone: '555-0100' })
    const seller = await references.createSeller({ name: `Seller ${suffix}`, email: `seller-${suffix}@example.test`, address: 'Test address', carrierId: carrier.id })
    const fetched = await references.getSeller(seller.id)
    const listed = await references.listCarriers()

    expect(fetched).toMatchObject({ id: seller.id, carrierId: carrier.id, carrierName: carrier.name, isActive: true })
    expect(listed).toEqual(expect.arrayContaining([expect.objectContaining({ id: carrier.id, sellerCount: 1 })]))
    expect(await references.deleteSeller(seller.id)).toBe(true)
    expect(await references.deleteCarrier(carrier.id)).toBe(true)
  })
})
