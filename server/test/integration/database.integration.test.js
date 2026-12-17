import { createHash, randomUUID } from 'node:crypto'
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

import { createRateConfigurationRepository } from '../../repositories/rateConfigurationRepository.js'
import { createReferenceService } from '../../services/referenceService.js'
import { createRateConfigurationService } from '../../services/rateConfigurationService.js'
import { createRateService } from '../../services/rateService.js'
import { createPasswordResetService } from '../../services/passwordResetService.js'
import { createAuthService } from '../../services/authService.js'
import { createUserService, hashUserPassword, verifyUserPassword } from '../../services/userService.js'
import { userRepository } from '../../repositories/userRepository.js'
import { User } from '../../models/users.js'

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

  test('stores and filters admin-managed seller business categories with carrier assignments', async () => {
    const referenceService = createReferenceService(references)
    const userService = createUserService()
    const authService = createAuthService({
      referenceService, userService, users: userRepository, secret: 'test-only-session-signing-key-for-sellers',
    })
    const api = request(createApp({
      orderService, referenceService, userService, authService: { ...authService, async authenticate(header) {
        if (header === 'Bearer admin') return { role: 'admin', userId: 'admin-test' }
        return authService.authenticate(header)
      } },
    }))
    const admin = 'Bearer admin'
    const path = '/api/v1/sellers'
    const { body: options } = await api.get(path + '/business-categories').set('Authorization', admin).expect(200)
    expect(options.data).toHaveLength(18)
    expect(options.data).toContain('Other')

    const carrier = (await references.listCarriers()).find(({ code }) => code === 'swiftship')
    const account = {
      name: 'Seller with categories', email: `${randomUUID()}@example.test`,
      password: 'integration-test-initial-password', carrierIds: [carrier.id],
    }
    const businessCategories = ['Clothing and Apparel', 'Electronics', 'Footwear', 'Other']
    const { body: seller } = await api.post(path).set('Authorization', admin)
      .send({ ...account, businessCategories, otherBusinessCategory: '  Musical Instruments  ' }).expect(201)
    expect(seller).toMatchObject({ businessCategories, otherBusinessCategory: 'Musical Instruments', carrierIds: [carrier.id] })
    const alternate = await references.createSeller({ name: 'Different category', email: `${randomUUID()}@example.test`,
      businessCategories: ['Other'], otherBusinessCategory: 'Gardening' })
    const find = (query) => api.get(path).query({ page: 1, ...query }).set('Authorization', admin)
    const builtIn = await find({ businessCategory: 'Electronics' }).expect(200)
    expect(builtIn.body.data.map(({ id }) => id)).toEqual([seller.id])
    const custom = await find({ businessCategory: 'Other', otherBusinessCategory: 'instruments' }).expect(200)
    expect(custom.body.data.map(({ id }) => id)).toEqual([seller.id])
    await find({ businessCategory: 'invalid' }).expect(400)
    await api.get(path + '/business-categories').expect(401)

    const storedUser = await User.findOne({ email: account.email }).lean()
    const session = await authService.login({ email: account.email, password: account.password })
    expect(storedUser.sellerId).toBe(seller.id)
    // The seller can sign in through the existing first-time-password flow.
    // A seller-role request also exercises the admin guard independently of that flow.
    expect(session.passwordChangeToken).toEqual(expect.any(String))
    const nonAdmin = request(createApp({
      orderService, referenceService, userService,
      authService: { authenticate: async () => ({ role: 'seller', sellerId: seller.id }) },
    }))
    await nonAdmin.post(path).send({ ...account, businessCategories }).expect(403)
    await nonAdmin.patch(`${path}/${seller.id}`).send({ businessCategories: [] }).expect(403)
    await api.patch(`${path}/${seller.id}`).set('Authorization', admin).send({ businessCategories: ['Other'] }).expect(400)
    const { body: updated } = await api.patch(`${path}/${seller.id}`).set('Authorization', admin)
      .send({ businessCategories: ['Electronics'] }).expect(200)
    expect(updated).toMatchObject({ businessCategories: ['Electronics'], otherBusinessCategory: null, carrierIds: [carrier.id] })
    const other = await find({ businessCategory: 'Other' }).expect(200)
    expect(other.body.data.map(({ id }) => id)).toEqual([alternate.id])
  })

  test('applies current seller pricing on cache hits, rejects stale quotes and preserves the carrier label ID', async () => {
    const carrier = (await references.listCarriers()).find(({ code }) => code === 'swiftship')
    const token = randomUUID()
    const seller = await references.createSeller({ name: 'Pricing Test', email: `${token}@example.test` }, { ids: [carrier.id], assignedBy: 'admin' })
    const other = await references.createSeller({ name: 'Other Pricing Test', email: `other-${token}@example.test` }, { ids: [carrier.id], assignedBy: 'admin' })
    const referenceService = createReferenceService(references)
    const repository = createRateConfigurationRepository(pool)
    const rateConfigurations = createRateConfigurationService({
      referenceService, repository,
      invalidateRates: async () => { throw new Error('Redis unavailable') },
    })
    const rawRate = { rateId: 'RATE-0123456789abcdef', carrierCode: carrier.code, carrierName: carrier.name,
      serviceName: 'Express', currency: 'USD', price: 100, estimatedDeliveryDays: 2 }
    const rateService = createRateService({
      orderService, rateConfigurations, listPermittedCarriers: referenceService.listPermittedCarriers,
      cache: { available: true, async get() { return { rates: [rawRate] } } },
    })
    const api = request(createApp({
      referenceService, orderService, rateConfigurations, rateService,
      userService: { getSellerStatuses: async () => [{ sellerId: seller.id, isActive: false }] },
      authService: {
        async authenticate(authorization) {
          return authorization === 'Bearer admin' ? { role: 'admin', userId: 'admin-test' }
            : { role: 'seller', sellerId: authorization === 'Bearer other' ? other.id : seller.id }
        },
      },
    }))
    const path = `/api/v1/carriers/${carrier.id}/rate-configurations`
    const rule = { sellerId: seller.id, service: 'Express', currency: 'USD', markupType: 'percentage',
      markup: 10, shippingCharge: 2, surcharge: 3, isActive: true }
    const dimensions = { lengthCm: 12, widthCm: 11, heightCm: 10 }
    try {
      await api.post(path).set('Authorization', 'Bearer seller').send(rule).expect(403)
      const { body: saved } = await api.post(path).set('Authorization', 'Bearer admin').send(rule).expect(201)
      const { body: rules } = await api.get(path + '?status=active&service=express&markupType=percentage')
        .set('Authorization', 'Bearer admin').expect(200)
      expect(rules.data).toMatchObject([{ id: saved.id, sellerId: seller.id }])
      const { body: sellerPage } = await api.get(`/api/v1/sellers?page=1&status=inactive&carrierId=${carrier.id}&name=Pricing%20Test`)
        .set('Authorization', 'Bearer admin').expect(200)
      expect(sellerPage.data).toMatchObject([{ id: seller.id, isActive: false }])
      const { body: carrierPage } = await api.get(`/api/v1/carriers?page=1&status=active&sellerId=${seller.id}&service=Express`)
        .set('Authorization', 'Bearer admin').expect(200)
      expect(carrierPage.data).toMatchObject([{ id: carrier.id }])
      await api.post(path).set('Authorization', 'Bearer admin').send({ ...rule, service: 'express' }).expect(409)
      const newOrder = (sellerId) => Order.create({ sellerId, customerName: 'Pricing test', origin: 'A', destination: 'B',
        shipmentDate: new Date(), estimatedDelivery: new Date(), packageCount: 1, weightKg: 1 })
      const order = await newOrder(seller.id)
      const otherOrder = await newOrder(other.id)
      const { body: quote } = await api.post(`/api/v1/orders/${order.id}/rates`).send({ dimensions }).expect(200)
      expect(quote.data).toEqual([{ ...rawRate, price: 115, rateId: expect.stringMatching(/^RATE-[0-9a-f]{16}$/) }])
      expect(quote.data[0].rateId).not.toBe(rawRate.rateId)
      const { body: otherQuote } = await api.post(`/api/v1/orders/${otherOrder.id}/rates`).set('Authorization', 'Bearer other')
        .send({ dimensions }).expect(200)
      expect(otherQuote.data).toEqual([rawRate])
      const editPath = `${path}/${saved.id}`
      await api.patch(editPath).set('Authorization', 'Bearer admin').send({ ...rule, markup: 20, revision: 1 }).expect(200)
      await api.patch(editPath).set('Authorization', 'Bearer admin').send({ ...rule, revision: 1 }).expect(409)
      await expect(rateService.selectRate(order.id, { dimensions, rateId: quote.data[0].rateId }, seller.id))
        .rejects.toMatchObject({ code: 'RATE_UNAVAILABLE' })
      const current = (await rateService.getRates(order.id, dimensions, seller.id)).rates[0]
      expect(current.price).toBe(125)
      expect((await rateService.selectRate(order.id, { dimensions, rateId: current.rateId }, seller.id)).selectedRate)
        .toMatchObject({ rateId: rawRate.rateId, price: 125 })
      const { body: history } = await api.get(`${editPath}/history`).set('Authorization', 'Bearer admin').expect(200)
      expect(history.data).toMatchObject([{ revision: 2, actor: 'admin-test' }, { revision: 1, actor: 'admin-test' }])
      const global = { ...rule, sellerId: null, markupType: 'fixed', markup: 4 }
      const { body: baseRule } = await api.post(path).set('Authorization', 'Bearer admin').send(global).expect(201)
      try {
        expect((await rateService.getRates(order.id, dimensions, seller.id)).rates[0].price).toBe(125)
        expect((await rateService.getRates(otherOrder.id, dimensions, other.id)).rates[0].price).toBe(109)
        await api.patch(editPath).set('Authorization', 'Bearer admin').send({ ...rule, isActive: false, revision: 2 }).expect(200)
        expect((await rateService.getRates(order.id, dimensions, seller.id)).rates[0].price).toBe(109)
        expect((await orderService.getOrder(order.id, undefined, seller.id)).selectedRate.price).toBe(125)
      } finally {
        await pool.query('DELETE FROM rate_configurations WHERE id = $1', [baseRule.id])
      }
    } finally {
      await references.deleteSeller(seller.id)
      await references.deleteSeller(other.id)
    }
  })

  test('requires admin approval, hashes reset links, consumes them once and invalidates old credentials', async () => {
    const email = `reset-${randomUUID()}@example.test`
    const seller = await references.createSeller({ name: 'Recovery Test', email })
    const original = 'Original integration passphrase'
    const user = await User.create({ name: seller.name, email, sellerId: seller.id, role: 'seller', password: await hashUserPassword(original) })
    const referenceService = createReferenceService(references)
    const authService = createAuthService({ referenceService, secret: randomUUID() + randomUUID() })
    const oldSession = await authService.login({ email, password: original })
    const delivered = []
    const invalidated = []
    let notifications = 0
    const passwordResets = createPasswordResetService({
      referenceService, notifySeller: async (message) => delivered.push(message),
      notifyAdmin: () => { notifications += 1 }, invalidateSessions: (id) => invalidated.push(id),
    })
    const api = request(createApp({ referenceService, authService: {
      authenticate: (header) => header === 'Bearer admin' ? { role: 'admin', userId: 'admin-test' } : authService.authenticate(header),
    }, passwordResets }))
    try {
      const path = '/api/v1/auth/password/reset/request'
      const [first, duplicate, missing] = await Promise.all([
        api.post(path).send({ email }).expect(202), api.post(path).send({ email }).expect(202),
        api.post(path).send({ email: `missing-${email}` }).expect(202),
      ])
      expect(first.body).toEqual(duplicate.body)
      expect(first.body).toEqual(missing.body)
      expect(notifications).toBe(1)
      const adminPath = '/api/v1/admin/password-resets'
      const { body: pending } = await api.get(adminPath).set('Authorization', 'Bearer admin').expect(200)
      const reset = pending.data.find((item) => item.sellerId === seller.id)
      expect(reset).toMatchObject({ status: 'Pending' })
      await api.patch(`${adminPath}/${reset.id}`).set('Authorization', `Bearer ${oldSession.token}`)
        .send({ decision: 'approve', verified: true }).expect(403)
      await api.patch(`${adminPath}/${reset.id}`).set('Authorization', 'Bearer admin')
        .send({ decision: 'approve', verified: false }).expect(400)
      expect(delivered).toHaveLength(0)
      const { body: approved } = await api.patch(`${adminPath}/${reset.id}`).set('Authorization', 'Bearer admin')
        .send({ decision: 'approve', verified: true }).expect(200)
      expect(approved).toMatchObject({ status: 'Approved', delivery: 'Sent' })
      expect(approved).not.toHaveProperty('tokenHash')
      const { token: resetToken } = delivered[0]
      const stored = await User.findById(user.id).select('+passwordReset').lean()
      expect(stored.passwordReset.tokenHash).toBe(createHash('sha256').update(resetToken).digest('hex'))
      await api.get('/api/v1/auth/password/reset/validate').set('Authorization', `Bearer ${resetToken}`).expect(204)
      const password = 'Replacement integration passphrase'
      const attempts = await Promise.allSettled([
        passwordResets.complete(resetToken, { password, confirmation: password }),
        passwordResets.complete(resetToken, { password, confirmation: password }),
      ])
      expect(attempts.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
      expect(invalidated).toEqual([user.id])
      expect(await verifyUserPassword(password, (await User.findById(user.id).select('+password').lean()).password)).toBe(true)
      await expect(authService.authenticate(`Bearer ${oldSession.token}`)).rejects.toMatchObject({ status: 401 })
      await api.get('/api/v1/auth/password/reset/validate').set('Authorization', `Bearer ${resetToken}`).expect(400)
    } finally {
      await User.findByIdAndDelete(user.id)
      await references.deleteSeller(seller.id)
    }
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
    const advanced = await request(app).get(`/search/orders?q=compas&orderId=${own.id}&shipmentStatus=LabelCreated&service=Ground&productName=Compass&sort=createdOldest`).expect(200)
    expect(advanced.body.data).toEqual([expect.objectContaining({ id: own.id, trackingNumber, shipmentStatus: 'LabelCreated' })])
    const unmatched = await request(app).get(`/search/orders?q=compas&orderId=${foreign.id}`).expect(200)
    expect(unmatched.body.data).toEqual([])
    await request(app).get('/search/orders?dateTo=2026-02-30').expect(400)
    for (const response of [filtered, ranked, combined]) {
      expect(response.body).toMatchObject({
        data: [{ id: own.id, productName: 'Compass' }],
        pagination: { totalRecords: 1 },
      })
    }
    expect(indexedScopes).toEqual(Array.from({ length: 4 }, () => ['compas', sellerId]))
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
