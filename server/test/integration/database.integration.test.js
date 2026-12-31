import { randomUUID } from 'node:crypto'
import mongoose from 'mongoose'
import { createClient } from 'redis'
import request from 'supertest'
import { setTimeout as wait } from 'node:timers/promises'
import { Order } from '../../models/Order.js'
import { BulkJob } from '../../models/BulkJob.js'
import { Product } from '../../models/Product.js'
import { OrderStatusView } from '../../models/OrderStatusView.js'
import { applyDashboardEvent, startDashboardProjection } from '../../services/dashboardProjection.js'
import { HttpError } from '../../errors.js'
import { createApp } from '../../app.js'
import * as orderService from '../../services/orderService.js'
import { createPostgresPool, initializePostgres } from '../../db/postgres.js'
import { orderRepository } from '../../repositories/orderRepository.js'
import { shipmentRepository } from '../../repositories/shipmentRepository.js'
import { createReferenceRepository } from '../../repositories/referenceRepository.js'
import { createCarrierRateCatalogRepository } from '../../repositories/carrierRateCatalogRepository.js'
import { migrateCarrierRateCatalog } from '../../db/migrations/carrierRateCatalog.js'
import { ensureSellerIdempotencyIndex, migrateOrderIdempotency } from '../../db/orderIdempotency.js'
import { createCarrierBaseRateService } from '../../services/carrierBaseRateService.js'
import { createShipmentService } from '../../services/shipmentService.js'
import { createMockLabel } from '../../../carrier-mock/rates.js'

import { createReferenceService } from '../../services/referenceService.js'
import { createRateService } from '../../services/rateService.js'
import { createRateCache, RATE_CACHE_TTL_SECONDS } from '../../services/rateCache.js'
import { createAuthService } from '../../services/authService.js'
import { createUserService } from '../../services/userService.js'
import { userRepository } from '../../repositories/userRepository.js'
import { User } from '../../models/users.js'

const runDatabaseIntegration = Boolean(process.env.TEST_MONGODB_URI && process.env.TEST_DATABASE_URL)
const integration = runDatabaseIntegration ? describe : describe.skip

integration('database integration boundaries (dedicated test databases only)', () => {
  const schema = `shiphub_test_${randomUUID().replaceAll('-', '')}`
  let setupPool
  let schemaCreated = false
  let pool
  let references
  let redis

  beforeAll(async () => {
    await mongoose.connect(process.env.TEST_MONGODB_URI, { autoIndex: false, autoCreate: false })
    await mongoose.connection.dropDatabase()
    // A fresh database must have production indexes before testing concurrent order creation.
    await Promise.all(Object.values(mongoose.models).map((model) => model.createIndexes()))
    await ensureSellerIdempotencyIndex()
    // Seed this suite in a fresh schema so previous test runs and carrier policies cannot affect quotes.
    setupPool = createPostgresPool(process.env.TEST_DATABASE_URL)
    await setupPool.query(`CREATE SCHEMA ${schema}`)
    schemaCreated = true
    const databaseUrl = new URL(process.env.TEST_DATABASE_URL)
    const options = databaseUrl.searchParams.get('options') ?? ''
    databaseUrl.searchParams.set('options', `${options} -c search_path=${schema}`.trim())
    pool = createPostgresPool(databaseUrl.toString())
    await initializePostgres(pool)
    await migrateCarrierRateCatalog(pool, async () => [])
    references = createReferenceRepository(pool)
    if (process.env.TEST_REDIS_URL) {
      redis = createClient({ url: process.env.TEST_REDIS_URL })
      await redis.connect()
    }
  })

  afterAll(async () => {
    if (redis?.isOpen) redis.destroy()
    try {
      if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase()
    } finally {
      try {
        await pool?.end()
        if (schemaCreated) await setupPool.query(`DROP SCHEMA ${schema} CASCADE`)
      } finally {
        await Promise.all([setupPool?.end(), mongoose.disconnect()])
      }
    }
  })

  test('seller carrier cards and bulk shipment validation share active assignments and domestic eligibility', async () => {
    const carrierInput = (code, name) => ({ code, name, trackingUrlTemplate: 'https://example.test/{trackingNumber}' })
    const owner = createReferenceService(references)
    const assigned = await owner.createCarrier({
      ...carrierInput('seller_cards_main', 'Card Carrier'),
      shippingCapabilities: { shipmentTypes: ['DOMESTIC'], originCountries: ['US'], destinationCountries: ['US'],
        services: ['Express', 'Archived', 'Future'], maximumWeightKg: 20 },
    })
    const hidden = await owner.createCarrier(carrierInput('seller_cards_hidden', 'Unassigned Carrier'))
    const disabled = await owner.createCarrier(carrierInput('seller_cards_disabled', 'Disabled Carrier'))
    const seller = await owner.createSeller({ name: 'Card Seller', email: `${randomUUID()}@example.test` }, 'admin')
    const other = await owner.createSeller({ name: 'Other Card Seller', email: `${randomUUID()}@example.test` }, 'admin')
    await owner.updateSeller(seller.id, { carrierIds: [assigned.id, disabled.id] }, 'admin')
    await owner.updateSeller(other.id, { carrierIds: [hidden.id] }, 'admin')
    await owner.updateCarrier(disabled.id, { isActive: false }, 'admin')

    const catalog = createCarrierBaseRateService({ repository: createCarrierRateCatalogRepository(pool), referenceService: owner })
    const saveService = (code, name, isActive = true) => catalog.saveService(assigned.id, { code, name, isActive })
    const express = await saveService('express', 'Express')
    const archived = await saveService('archived', 'Archived', false)
    const future = await saveService('future', 'Future')
    const excluded = await saveService('excluded', 'Excluded')
    const saveRate = (service, changes = {}) => catalog.save(assigned.id, {
      serviceId: service.id, zone: 'Domestic', currency: 'USD', pricingType: 'linear', basePrice: 10, pricePerKg: 1,
      minimumWeightKg: 0, maximumWeightKg: 40, volumetricDivisor: 5000, roundingIncrementKg: 0.01,
      deliveryDays: 2, effectiveStart: '2000-01-01', isActive: true, ...changes,
    }, 'admin')
    await saveRate(express)
    await saveRate(express, { zone: 'Alternate', currency: 'CAD', deliveryDays: 4, origins: ['Boston'] })
    await saveRate(archived)
    await saveRate(future, { effectiveStart: '2099-01-01' })
    await saveRate(excluded)

    let carrierQueries = 0
    const observedRepository = createReferenceRepository({ query(...args) { carrierQueries++; return pool.query(...args) } })
    const referenceService = createReferenceService(observedRepository)
    let reachable = true
    const probes = []
    const carrierClient = { async checkCarrierAvailability(shipment, code) {
      probes.push(code)
      if (!reachable) throw new HttpError(503, 'CARRIER_UNAVAILABLE', 'Unavailable')
    } }
    const rateService = createRateService({ orderService, carrierClient, listPermittedCarriers: referenceService.listPermittedCarriers, baseRates: catalog })
    const api = request(createApp({
      orderService, referenceService, baseRates: catalog, rateService,
      authService: { async authenticate(header) {
        if (header === 'Bearer card-seller') return { role: 'seller', sellerId: seller.id }
        if (header === 'Bearer other-seller') return { role: 'seller', sellerId: other.id }
        throw new HttpError(401, 'UNAUTHORIZED', 'Sign in.')
      } },
    }))
    const sellerAuth = 'Bearer card-seller'
    const permittedPath = '/api/v1/carriers/permitted'
    const own = await api.get(permittedPath).query({ sellerId: other.id }).set('Authorization', sellerAuth).expect(200)
    expect(carrierQueries).toBe(1)
    expect(own.body.data).toMatchObject([{ id: assigned.id, isActive: true, services: [{
      id: express.id, name: 'Express', minimumDeliveryDays: 2, maximumDeliveryDays: 4, maximumWeightKg: 20, currencies: ['CAD', 'USD'],
    }] }])
    const theirs = await api.get(permittedPath).set('Authorization', 'Bearer other-seller').expect(200)
    expect(theirs.body.data).toMatchObject([{ id: hidden.id, services: [] }])
    const assignedPath = `/api/v1/carriers/${assigned.id}`
    await api.get(assignedPath + '/services').set('Authorization', sellerAuth).expect(403)
    await api.get(`/api/v1/carriers/${hidden.id}/rate-card/configurations`).set('Authorization', sellerAuth).expect(403)

    const shipment = {
      senderCountryCode: 'US', receiverCountryCode: 'US', origin: 'Austin', destination: 'Dallas',
      senderAddress: { postalCode: '78701' }, receiverAddress: { postalCode: '75201' }, weightKg: 2,
      dimensions: { lengthCm: 10, widthCm: 10, heightCm: 10 },
    }
    await expect(rateService.requireAvailability({ ...shipment, receiverCountryCode: 'CA' }, seller.id))
      .rejects.toMatchObject({ code: 'DOMESTIC_SHIPPING_ONLY' })
    await expect(rateService.requireAvailability({ ...shipment, weightKg: 21 }, seller.id))
      .rejects.toMatchObject({ code: 'NO_AVAILABLE_CARRIER_SERVICES' })
    await expect(rateService.requireAvailability(shipment, seller.id)).resolves.toBeUndefined()
    expect(probes).toEqual([assigned.code])
    reachable = false
    await expect(rateService.requireAvailability(shipment, seller.id))
      .rejects.toMatchObject({ code: 'NO_AVAILABLE_CARRIER_SERVICES' })
    expect(probes).toEqual([assigned.code, assigned.code, assigned.code])
    await owner.updateSeller(seller.id, { carrierIds: [] }, 'admin')
    expect((await api.get(permittedPath).set('Authorization', sellerAuth).expect(200)).body.data).toEqual([])
    await expect(rateService.requireAvailability(shipment, seller.id)).rejects.toMatchObject({ code: 'NO_ACTIVE_CARRIERS' })
  })

  test('admin-managed base rates protect overlapping zones and preserve a selected order quote', async () => {
    let seller
    const quoteCache = createRateCache({ client: redis })
    const referenceService = createReferenceService(references, { quoteCache })
    const baseRates = createCarrierBaseRateService({
      referenceService, quoteCache, repository: createCarrierRateCatalogRepository(pool), now: () => new Date('2026-12-20T10:00:00Z'),
    })
    const carrierClient = {
      async checkCarrierAvailability() {},
      async createLabel(input) { return createMockLabel(input) },
    }
    const services = { orderService, carrierClient, listPermittedCarriers: referenceService.listPermittedCarriers }
    const app = createApp({
      orderService, referenceService, userService: {}, baseRates,
      rateService: createRateService({ ...services, baseRates, quoteCache }),
      shipmentService: createShipmentService(services),
      authService: { async authenticate(header) {
        if (header === 'Bearer admin') return { role: 'admin', userId: 'base-rates-admin' }
        if (header === 'Bearer seller') return { role: 'seller', sellerId: seller.id }
        throw new HttpError(401, 'UNAUTHORIZED', 'Sign in.')
      } },
    })
    const api = request(app)
    const admin = 'Bearer admin'
    const sellerToken = 'Bearer seller'
    const { body: carrier } = await api.post('/api/v1/carriers').set('Authorization', admin)
      .send({ name: 'Catalog Test Carrier', code: 'catalog_test', trackingUrlTemplate: 'https://example.test/{trackingNumber}' }).expect(201)
    seller = await references.createSeller({ name: 'Base rate seller', email: `${randomUUID()}@example.test` },
      { ids: [carrier.id], assignedBy: 'admin' })
    const servicePath = `/api/v1/carriers/${carrier.id}/services`
    await api.post(servicePath).set('Authorization', sellerToken).send({ code: 'blocked', name: 'Blocked' }).expect(403)
    const addService = (code, name) => api.post(servicePath).set('Authorization', admin).send({ code, name }).expect(201)
    const { body: priority } = await addService('priority', 'Regional Priority')
    const { body: economy } = await addService('economy', 'National Economy')
    const { body: servicesList } = await api.get(servicePath).set('Authorization', admin).expect(200)
    expect(servicesList.data.map(({ id }) => id)).toEqual([economy.id, priority.id])
    const path = `/api/v1/carriers/${carrier.id}/rate-card/configurations`
    const input = {
      serviceName: 'Regional Priority', serviceId: priority.id, zone: 'Texas', currency: 'USD', pricingType: 'linear',
      basePrice: 15, pricePerKg: 3, minimumWeightKg: 0, maximumWeightKg: 20, volumetricDivisor: 5000,
      roundingIncrementKg: 0.01, deliveryDays: 2, effectiveStart: '2026-12-01', effectiveEnd: '2026-12-31',
      isActive: true, origins: ['Austin'], destinations: ['Dallas'], productCategories: ['Books'],
    }
    await api.post(path).set('Authorization', sellerToken).send(input).expect(403)
    await api.get(path).set('Authorization', sellerToken).expect(403)
    await api.post(path + '/preview').set('Authorization', sellerToken).send({}).expect(403)
    const results = await Promise.all(Array.from({ length: 2 }, () => api.post(path).set('Authorization', admin).send(input)))
    expect(results.map(({ status }) => status).sort()).toEqual([201, 409])
    const saved = results.find(({ status }) => status === 201).body
    await api.post(path).set('Authorization', admin).send({ ...input, serviceName: 'National Economy', serviceId: economy.id, currency: 'EUR' }).expect(201)
    await api.post(path).set('Authorization', admin).send({ ...input, currency: 'EUR' }).expect(409)
    const { body: list } = await api.get(path).set('Authorization', admin).expect(200)
    expect(list.data).toHaveLength(2)
    expect(list.currencies).toEqual(expect.arrayContaining(['USD', 'INR', 'EUR', 'GBP']))
    const dimensions = { lengthCm: 10, widthCm: 10, heightCm: 10 }
    const preview = await api.post(path + '/preview').set('Authorization', admin).send({
      configuration: Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'serviceId')), shipment: { origin: 'Austin', destination: 'Dallas', weightKg: 5, dimensions, productCategory: 'Books' },
    }).expect(200)
    expect(preview.body).toMatchObject({ price: 30, chargeableWeightKg: 5 })
    const makeOrder = (productCategory) => Order.create({
      sellerId: seller.id, customerName: 'Book shop', productCategory, origin: 'Austin', destination: 'Dallas',
      shipmentDate: new Date('2026-12-20'), estimatedDelivery: new Date('2026-12-22'), packageCount: 1, weightKg: 5,
    })
    const order = await makeOrder('Books')
    const unsupported = await makeOrder('Electronics')
    const shop = (id) => api.post(`/api/v1/orders/${id}/rates`).set('Authorization', sellerToken).send({ dimensions })
      .expect('Cache-Control', 'private, no-store')
    const { body: unavailable } = await shop(unsupported.id).expect(200)
    expect(unavailable.data).toEqual([])
    expect(unavailable.unavailableCarriers).toHaveLength(2)
    expect(unavailable.unavailableCarriers.every(({ reason }) => reason === 'unsupported_product_category')).toBe(true)
    const { body: quotes } = await shop(order.id).expect(200)
    expect(quotes.data.map(({ currency, price }) => ({ currency, price }))).toEqual([{ currency: 'EUR', price: 30 }, { currency: 'USD', price: 30 }])
    const selected = quotes.data[1]
    async function redisKeys(serviceId = '*', orderId = order.id) {
      const keys = []
      for await (const page of redis.scanIterator({ MATCH: `shiphub:quotes:v1:${seller.id}:${orderId}:${carrier.id}:${serviceId}:*:*` })) {
        keys.push(...page)
      }
      return keys
    }
    if (redis) {
      const keys = await redisKeys()
      expect(keys).toHaveLength(2)
      const priorityKeys = await redisKeys(priority.id)
      expect(priorityKeys).toEqual([`shiphub:quotes:v1:${seller.id}:${order.id}:${carrier.id}:${priority.id}:${saved.id}:1`])
      for (const key of keys) {
        const remaining = await redis.ttl(key)
        expect(remaining).toBeGreaterThan(0)
        expect(remaining).toBeLessThanOrEqual(RATE_CACHE_TTL_SECONDS)
        expect(JSON.parse(await redis.get(key)).quote.price).toBe(30)
      }
    }
    expect((await Order.findById(order.id).lean()).selectedRate).toBeUndefined()
    await api.post(`/api/v1/orders/${order.id}/rate`).set('Authorization', sellerToken)
      .send({ rateId: selected.rateId, dimensions }).expect(200)
    const ratePath = path + '/' + saved.id
    await api.patch(ratePath).set('Authorization', admin).send({ ...input, revision: saved.revision, basePrice: 24 }).expect(200)
    if (redis) {
      expect(await redisKeys(priority.id)).toEqual([])
      expect(await redisKeys(economy.id)).toHaveLength(1)
    }
    const { body: refreshed } = await shop(order.id).expect(200)
    expect(refreshed.data.map(({ currency, price }) => [currency, price])).toEqual([['EUR', 30], ['USD', 39]])
    if (redis) {
      const outageOrder = await makeOrder('Books')
      redis.destroy()
      try {
        const { body } = await shop(outageOrder.id).expect(200)
        expect(body.data.map(({ price }) => price)).toEqual([30, 39])
      } finally {
        await redis.connect()
      }
      expect(await redisKeys('*', outageOrder.id)).toEqual([])
    }
    const another = await makeOrder('Books')
    const stale = await api.post(`/api/v1/orders/${another.id}/rate`).set('Authorization', sellerToken)
      .send({ rateId: selected.rateId, dimensions }).expect(409)
    expect(stale.body.error).toMatchObject({ code: 'RATE_UNAVAILABLE', message: 'Rate updated, please compare again.' })
    await api.patch(servicePath + '/' + economy.id).set('Authorization', admin).send({ isActive: false }).expect(200)
    if (redis) {
      expect(await redisKeys(economy.id)).toEqual([])
      expect(await redisKeys(priority.id)).toHaveLength(1)
    }
    expect((await shop(order.id).expect(200)).body.data.map(({ currency }) => currency)).toEqual(['USD'])

    await api.patch(ratePath + '/status').set('Authorization', admin).send({ revision: saved.revision, isActive: false }).expect(409)
    await api.patch(ratePath + '/status').set('Authorization', admin).send({ revision: 2, isActive: false }).expect(200)
    if (redis) expect(await redisKeys(priority.id)).toEqual([])
    const { body: history } = await api.get(ratePath + '/history').set('Authorization', admin).expect(200)
    expect(history.data.map(({ revision, after }) => [revision, after.basePrice, after.isActive]))
      .toEqual([[3, 24, false], [2, 24, true], [1, 15, true]])
    const { body: confirmed } = await api.get(`/api/v1/orders/${order.id}`).set('Authorization', sellerToken).expect(200)
    expect(confirmed.selectedRate).toMatchObject({ price: 30, currency: 'USD', serviceName: input.serviceName,
      pricingBreakdown: { revision: 1, baseRate: 30, total: 30 } })
    const { body: label } = await api.post(`/api/v1/orders/${order.id}/shipments/labels`).set('Authorization', sellerToken).expect(201)
    expect(label).toMatchObject({ price: 30, currency: 'USD', serviceName: input.serviceName })
    await api.put(`/api/v1/orders/${order.id}`).set('Authorization', admin).send({}).expect(409)
  })

  test('creates, quotes and fulfills domestic orders and rejects cross-border shipping with seller-scoped products', async () => {
    const carriers = await references.listCarriers()
    const [priorityCarrier, domesticCarrier] = ['greenfreight', 'parcelpost'].map((code) =>
      carriers.find((carrier) => carrier.code === code))
    const seller = await references.createSeller({ name: 'Priority seller', email: `${randomUUID()}@example.test` },
      { ids: [priorityCarrier.id, domesticCarrier.id] })
    const other = await references.createSeller({ name: 'Other catalog', email: `${randomUUID()}@example.test` })
    const referenceService = createReferenceService(references)
    const baseRates = createCarrierBaseRateService({
      referenceService, repository: createCarrierRateCatalogRepository(pool), now: () => new Date('2026-12-20T10:00:00Z'),
    })
    let failLabel = true
    let successfulLabels = 0
    const carrierClient = {
      async checkCarrierAvailability() {},
      async createLabel(input) {
        if (failLabel) throw new HttpError(503, 'CARRIER_UNAVAILABLE', 'Carrier temporarily unavailable.')
        successfulLabels += 1
        return createMockLabel(input)
      },
    }
    const services = { orderService, carrierClient, listPermittedCarriers: referenceService.listPermittedCarriers }
    const admin = 'Bearer admin'
    const sellerToken = 'Bearer priority'
    const otherToken = 'Bearer other-catalog'
    const identities = new Map([
      [admin, { role: 'admin', userId: 'shipping-admin' }],
      [sellerToken, { role: 'seller', sellerId: seller.id }],
      [otherToken, { role: 'seller', sellerId: other.id }],
    ])
    const api = request(createApp({
      orderService, referenceService, userService: {}, baseRates,
      rateService: createRateService({ ...services, baseRates }),
      shipmentService: createShipmentService(services),
      authService: { async authenticate(header) {
        if (identities.has(header)) return identities.get(header)
        throw new HttpError(401, 'UNAUTHORIZED', 'Sign in.')
      } },
    }))
    const carrierPath = `/api/v1/carriers/${priorityCarrier.id}`
    const policy = {
      shipmentTypes: ['DOMESTIC'], originCountries: ['CA'], destinationCountries: ['CA'],
      services: ['Domestic Priority'], maximumWeightKg: 25,
      maximumDimensions: { lengthCm: 50, widthCm: 50, heightCm: 50 },
      restrictedProductCategories: ['Batteries'],
    }
    await api.patch(carrierPath).set('Authorization', sellerToken).send({ shippingCapabilities: policy }).expect(403)
    await api.patch(carrierPath).set('Authorization', admin).send({ shippingCapabilities: policy }).expect(200)
    await api.patch(`/api/v1/carriers/${domesticCarrier.id}`).set('Authorization', admin)
      .send({ shippingCapabilities: { shipmentTypes: ['DOMESTIC'], originCountries: ['US'], destinationCountries: ['US'] } }).expect(200)
    await api.post(carrierPath + '/services').set('Authorization', admin).send({
      code: 'domestic-priority', name: 'Domestic Priority',
    }).expect(201)
    await api.post(carrierPath + '/rate-card/configurations').set('Authorization', admin).send({
      serviceName: 'Domestic Priority', zone: 'Canada', currency: 'USD', pricingType: 'linear',
      shipmentType: 'DOMESTIC', originCountries: ['CA'], destinationCountries: ['CA'],
      basePrice: 20, pricePerKg: 2, surcharge: 4,
      minimumWeightKg: 0, maximumWeightKg: 25, volumetricDivisor: 5000, roundingIncrementKg: 0.01,
      deliveryDays: 5, effectiveStart: '2026-01-01', isActive: true,
    }).expect(201)

    const products = '/api/v1/products'
    const { body: product } = await api.post(products).set('Authorization', sellerToken)
      .send({ name: 'Book & cover', category: 'Books' }).expect(201)
    const { body: otherProduct } = await api.post(products).set('Authorization', otherToken)
      .send({ name: 'Book & cover', category: 'Books' }).expect(201)
    await api.get(products).query({ sellerId: other.id }).set('Authorization', sellerToken).expect(403)

    const usAddress = { name: 'Sender', street: '1 Main Street', city: 'Detroit', region: 'MI', postalCode: '48201', countryCode: 'us' }
    const receiverAddress = { name: 'Receiver', street: '10 South Street', city: 'Windsor', region: 'ON', postalCode: 'N9A 1A1', countryCode: 'CA' }
    const senderAddress = { ...receiverAddress, name: 'Sender' }
    const input = {
      senderAddress, receiverAddress, origin: 'Windsor', destination: 'Windsor', productId: product.id,
      customerName: 'Shipping customer', productQuantity: 2, packageCount: 1, weightKg: 2,
      shipmentDate: '2026-12-20', estimatedDelivery: '2026-12-27', dimensions: { lengthCm: 20, widthCm: 10, heightCm: 10 },
    }
    const create = (body, key = randomUUID()) => api.post('/api/v1/orders').set('Authorization', sellerToken).set('Idempotency-Key', key).send(body)
    await create({ ...input, productId: otherProduct.id }).expect(403)
    await create({ ...input, receiverAddress: { ...receiverAddress, countryCode: 'XX' } }).expect(400)
    await create({ ...input, receiverAddress: { ...receiverAddress, postalCode: 'invalid' } }).expect(400)
    expect((await create({ ...input, senderAddress: usAddress }).expect(400)).body.error.code).toBe('DOMESTIC_SHIPPING_ONLY')
    await create({ ...input, customs: {} }).expect(400)

    const domesticInput = { ...input, senderAddress: usAddress, receiverAddress: { ...usAddress, name: 'Domestic receiver' } }
    const graphqlCreate = (input) => api.post('/graphql').set('Authorization', admin).send({
      query: `mutation($input: CreateOrderInput!, $seller: ID!) {
        createOrder(input: $input, sellerId: $seller) { id shipmentType senderCountryCode receiverCountryCode }
      }`,
      variables: { input, seller: seller.id },
    }).expect(200)
    const crossBorder = await graphqlCreate({ ...input, senderAddress: usAddress })
    expect(crossBorder.body.errors[0].extensions.code).toBe('DOMESTIC_SHIPPING_ONLY')
    const { body: graphql } = await graphqlCreate(domesticInput)
    expect(graphql.errors).toBeUndefined()
    const domestic = graphql.data.createOrder
    expect(domestic).toMatchObject({ shipmentType: 'DOMESTIC', senderCountryCode: 'US', receiverCountryCode: 'US' })
    const quote = (id) => api.post(`/api/v1/orders/${id}/rates`).set('Authorization', sellerToken).send({})
    expect((await quote(domestic.id).expect(200)).body.data.map(({ carrierCode }) => carrierCode)).toEqual([domesticCarrier.code])

    const ukAddress = { ...receiverAddress, countryCode: 'GB', city: 'London', region: 'London', postalCode: 'SW1A 1AA' }
    const { body: unsupported } = await create({ ...input, senderAddress: ukAddress, receiverAddress: ukAddress }).expect(201)
    expect((await quote(unsupported.id).expect(409)).body.error.code).toBe('UNSUPPORTED_DESTINATION')
    const { body: restrictedProduct } = await api.post(products).set('Authorization', sellerToken)
      .send({ name: 'Test battery', category: 'Batteries' }).expect(201)
    const { body: restricted } = await create({ ...input, productId: restrictedProduct.id }).expect(201)
    expect((await quote(restricted.id).expect(409)).body.error.code).toBe('RESTRICTED_PRODUCT')

    const key = randomUUID()
    const created = await Promise.all([create(input, key), create(input, key)])
    expect(created.map(({ status }) => status).sort()).toEqual([200, 201])
    const order = created[0].body
    expect(created[1].body.id).toBe(order.id)
    expect(order).toMatchObject({ shipmentType: 'DOMESTIC', senderCountryCode: 'CA', receiverCountryCode: 'CA', productName: product.name })
    const path = `/api/v1/orders/${order.id}`
    await api.put(path).set('Authorization', sellerToken).send({ ...input, senderAddress: usAddress }).expect(400)
    await api.put(path).set('Authorization', sellerToken).send(input).expect(200)
    const historical = await Order.create({
      ...input, sellerId: seller.id, orderNumber: 'HISTORICAL-CROSS-BORDER', shipmentType: 'INTERNATIONAL',
      senderAddress: usAddress, senderCountryCode: 'US', receiverCountryCode: 'CA',
    })
    expect((await api.get(`/api/v1/orders/${historical.id}`).set('Authorization', sellerToken).expect(200)).body.shipmentType).toBe('INTERNATIONAL')
    expect((await quote(historical.id).expect(400)).body.error.code).toBe('DOMESTIC_SHIPPING_ONLY')
    const { body: result } = await quote(order.id).expect(200)
    expect(result.data).toHaveLength(1)
    const rate = result.data[0]
    expect(rate).toMatchObject({ carrierCode: priorityCarrier.code, price: 28, pricingBreakdown: {
      baseRate: 24, total: 28, surcharge: 4,
    } })
    await api.post(path + '/rate').set('Authorization', sellerToken).send({ rateId: 'RATE-0011223344556677' }).expect(409)
    await api.post(path + '/rate').set('Authorization', sellerToken).send({ rateId: rate.rateId }).expect(200)

    const createLabel = () => api.post(path + '/shipments/labels').set('Authorization', sellerToken)
    await createLabel().expect(503)
    failLabel = false
    const label = await createLabel().expect(201)
    const replay = await createLabel().expect(200)
    expect(label.body.trackingNumber).toBe(replay.body.trackingNumber)
    expect(successfulLabels).toBe(1)
    await api.get(path + '/shipment/documents/commercial-invoice').set('Authorization', sellerToken).expect(400)
    await api.put(path).set('Authorization', sellerToken).send(input).expect(409)

    for (const id of [order.id, domestic.id, historical.id]) await applyDashboardEvent('order', await Order.findById(id).lean())
    const dashboard = await api.get('/api/v1/dashboard/orders').set('Authorization', sellerToken).expect(200)
    expect(dashboard.body.data.map(({ id }) => id)).toEqual(expect.arrayContaining([order.id, domestic.id, historical.id]))
    const adminFiltered = await api.get('/api/v1/search/orders').query({ shipmentType: 'DOMESTIC', sellerId: seller.id }).set('Authorization', admin).expect(200)
    expect(adminFiltered.body.data.map(({ id }) => id)).toEqual(expect.arrayContaining([domestic.id, order.id]))
    expect(adminFiltered.body.data.map(({ id }) => id)).not.toContain(historical.id)
    const assign = `/api/v1/orders/${domestic.id}/seller`
    await api.patch(assign).set('Authorization', admin).send({ sellerId: other.id, productId: product.id }).expect(403)
    await api.patch(assign).set('Authorization', admin).send({ sellerId: other.id, productId: otherProduct.id }).expect(200)
    await quote(domestic.id).expect(404)
    await api.get(`/api/v1/orders/${domestic.id}`).set('Authorization', otherToken).expect(200)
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

  test('uses the imported catalog price and serves reference filters', async () => {
    const carrier = (await references.listCarriers()).find(({ code }) => code === 'swiftship')
    const token = randomUUID()
    const seller = await references.createSeller({ name: 'Pricing Test', email: `${token}@example.test` }, { ids: [carrier.id], assignedBy: 'admin' })
    const referenceService = createReferenceService(references)
    const baseRates = createCarrierBaseRateService({ referenceService, repository: createCarrierRateCatalogRepository(pool) })
    const rateService = createRateService({ orderService, listPermittedCarriers: referenceService.listPermittedCarriers,
      baseRates, carrierClient: { async checkCarrierAvailability() {} } })
    const api = request(createApp({
      referenceService, orderService, rateService,
      userService: { getSellerStatuses: async () => [{ sellerId: seller.id, isActive: false }] },
      authService: {
        async authenticate(authorization) {
          return authorization === 'Bearer admin' ? { role: 'admin', userId: 'admin-test' }
            : { role: 'seller', sellerId: seller.id }
        },
      },
    }))
    const path = `/api/v1/carriers/${carrier.id}/rate-configurations`
    const dimensions = { lengthCm: 12, widthCm: 11, heightCm: 10 }
    try {
      const { body: sellerPage } = await api.get(`/api/v1/sellers?page=1&status=inactive&carrierId=${carrier.id}&name=Pricing%20Test`)
        .set('Authorization', 'Bearer admin').expect(200)
      expect(sellerPage.data).toMatchObject([{ id: seller.id, isActive: false }])
      const { body: carrierPage } = await api.get(`/api/v1/carriers?page=1&status=active&sellerId=${seller.id}&service=Express`)
        .set('Authorization', 'Bearer admin').expect(200)
      expect(carrierPage.data).toMatchObject([{ id: carrier.id }])
      await api.get(path).set('Authorization', 'Bearer admin').expect(404)
      await api.post(path).set('Authorization', 'Bearer admin').send({}).expect(404)
      const order = await Order.create({ sellerId: seller.id, customerName: 'Pricing test', origin: 'A', destination: 'B',
        shipmentDate: new Date(), estimatedDelivery: new Date(), packageCount: 1, weightKg: 1 })
      const { body: quote } = await api.post(`/api/v1/orders/${order.id}/rates`).send({ dimensions }).expect(200)
      expect(quote.data).toHaveLength(1)
      const [rate] = quote.data
      expect(rate).toMatchObject({ serviceName: 'Express', price: 17.91 })
      const selected = await rateService.selectRate(order.id, { dimensions, rateId: rate.rateId }, seller.id)
      expect(selected.selectedRate).toMatchObject({ rateId: rate.rateId, price: 17.91 })
    } finally {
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

  describe('order idempotency by seller', () => {
    const input = {
      customerName: 'Idempotency customer',
      origin: 'Austin, TX',
      destination: 'Dallas, TX',
      shipmentDate: '2026-12-10',
      estimatedDelivery: '2026-12-12',
      packageCount: 1,
      weightKg: 2,
    }

    test('backfills legacy keys, keeps the old index during rollout, and can be finalized twice', async () => {
      async function legacyOrder(sellerId, idempotencyKey) {
        const order = await Order.create({ ...input, sellerId })
        await Order.collection.updateOne({ _id: order._id }, { $set: { idempotencyKey } })
        return { id: order.id, _id: order._id, idempotencyKey }
      }

      const oldIndex = 'unique_idempotency_key'
      const owner = randomUUID()
      const formerOwner = randomUUID()
      const job = await BulkJob.create({ sellerId: formerOwner, kind: 'import', key: randomUUID(), fingerprint: 'fixture' })
      const manual = await legacyOrder(owner, randomUUID())
      const imported = await legacyOrder(owner, `bulk.${job.id}.0`)
      await Order.collection.createIndex({ idempotencyKey: 1 }, { name: oldIndex, sparse: true, unique: true })

      // The upgraded API can still find a legacy key for its current seller while rollout is in progress.
      expect(await orderRepository.findByIdempotencyKey(manual.idempotencyKey, owner)).toMatchObject({ _id: manual._id })
      expect(await orderRepository.findByIdempotencyKey(manual.idempotencyKey, formerOwner)).toBeNull()

      await migrateOrderIdempotency()
      expect((await Order.collection.indexes()).map(({ name }) => name)).toEqual(
        expect.arrayContaining([oldIndex, 'unique_idempotency_key_by_seller']),
      )
      expect(await orderRepository.findByIdempotencyKey(imported.idempotencyKey, owner)).toBeNull()
      expect(await orderRepository.findByIdempotencyKey(imported.idempotencyKey, formerOwner)).toMatchObject({ _id: imported._id })

      const insertedDuringRollout = await legacyOrder(owner, randomUUID())
      await Order.collection.updateOne({ _id: insertedDuringRollout._id }, { $unset: { sellerId: 1 } })
      await expect(migrateOrderIdempotency({ finalize: true })).rejects.toThrow('no valid seller scope')
      expect((await Order.collection.indexes()).map(({ name }) => name)).toContain(oldIndex)

      await Order.collection.updateOne({ _id: insertedDuringRollout._id }, { $set: { sellerId: owner } })
      await migrateOrderIdempotency({ finalize: true })
      await migrateOrderIdempotency({ finalize: true })
      expect((await Order.collection.indexes()).map(({ name }) => name)).not.toContain(oldIndex)
      expect(await Order.findById(insertedDuringRollout.id).select('+idempotencySellerId').lean())
        .toMatchObject({ idempotencySellerId: owner })
    })

    test('allows two sellers to create independently with the same key', async () => {
      const key = randomUUID()
      const firstSeller = randomUUID()
      const secondSeller = randomUUID()
      const first = await orderService.createOrder(input, key, orderRepository, firstSeller)
      const second = await orderService.createOrder(input, key, orderRepository, secondSeller)

      expect(first).toMatchObject({ replayed: false, order: { sellerId: firstSeller } })
      expect(second).toMatchObject({ replayed: false, order: { sellerId: secondSeller } })
      expect(second.order.id).not.toBe(first.order.id)
    })

    test('replays concurrent requests by one seller without duplicating the order', async () => {
      const key = randomUUID()
      const sellerId = randomUUID()
      const results = await Promise.all([
        orderService.createOrder(input, key, orderRepository, sellerId),
        orderService.createOrder(input, key, orderRepository, sellerId),
      ])

      expect(results.map(({ replayed }) => replayed).sort()).toEqual([false, true])
      expect(results[0].order.id).toBe(results[1].order.id)
      expect(await Order.countDocuments({ sellerId, idempotencyKey: key })).toBe(1)
    })

    test('replays the original catalog order after the product changes or becomes unavailable', async () => {
      const sellerId = randomUUID()
      const product = await Product.create({ sellerId, name: 'Original product', category: 'General' })
      const draft = {
        ...input, productId: String(product._id), productQuantity: 1,
        senderAddress: { name: 'Sender', street: 'First Street', city: 'Austin', region: 'TX', postalCode: '78701', countryCode: 'US' },
        receiverAddress: { name: 'Receiver', street: 'Second Street', city: 'Dallas', region: 'TX', postalCode: '75201', countryCode: 'US' },
        dimensions: { lengthCm: 20, widthCm: 15, heightCm: 10 },
      }
      const key = randomUUID()
      const { order } = await orderService.createOrder(draft, key, orderRepository, sellerId)
      await Product.updateOne({ _id: product._id }, { name: 'Renamed product' })
      await expect(orderService.createOrder(draft, key, orderRepository, sellerId))
        .resolves.toMatchObject({ replayed: true, order: { id: order.id, productName: 'Original product' } })
      await Product.deleteOne({ _id: product._id })
      await expect(orderService.createOrder(draft, key, orderRepository, sellerId))
        .resolves.toMatchObject({ replayed: true, order: { id: order.id } })
      await expect(orderService.createOrder({ ...draft, productQuantity: 2 }, key, orderRepository, sellerId))
        .rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' })
    })

    test('retains the original scope after an admin reassigns the order', async () => {
      const key = randomUUID()
      const originalSeller = randomUUID()
      const assignedSeller = randomUUID()
      const { order } = await orderService.createOrder(input, key, orderRepository, originalSeller)
      await orderService.assignOrder(order.id, assignedSeller, orderRepository)

      await expect(orderService.createOrder(input, key, orderRepository, originalSeller))
        .rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' })
      const independent = await orderService.createOrder(input, key, orderRepository, assignedSeller)
      expect(independent).toMatchObject({ replayed: false, order: { sellerId: assignedSeller } })
      expect(independent.order.id).not.toBe(order.id)
      expect(await Order.countDocuments({ idempotencySellerId: originalSeller, idempotencyKey: key })).toBe(1)
    })
  })

  test('filters shipments and validates ranked search hits against current order ownership', async () => {
    const sellerId = randomUUID()
    const otherSellerId = randomUUID()
    const create = (owner) => orderRepository.create({
      sellerId: owner, customerName: 'Christopher Chen', productName: 'Compass', origin: 'Austin',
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
      serviceName: 'Ground', rateId: 'RATE-ORDER-SEARCH', price: 8, currency: 'USD',
      trackingNumber, labelReference: 'LBL-ORDER-SEARCH', status: 'LabelCreated',
    })
    const indexedScopes = []
    const services = {
      orderService, referenceService: {}, userService: {}, rateService: {}, shipmentService: {},
      authService: { authenticate: async () => ({ role: 'seller', sellerId }) },
      integrationKeys: { authenticate: async () => ({ sellerId }) },
    }
    const app = createApp({
      ...services,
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
    const withText = await request(app).get('/search/orders?q=compas&customerName=Chris').expect(200)
    expect(withText.body.data).toEqual([expect.objectContaining({ id: own.id })])
    const mismatchedName = await request(app).get('/search/orders?q=compas&customerName=Jane').expect(200)
    expect(mismatchedName.body.data).toEqual([])
    expect(indexedScopes).toEqual(Array.from({ length: 6 }, () => ['compas', sellerId]))

    const withoutSearch = request(createApp(services))
    await applyDashboardEvent('order', own.toObject())
    await applyDashboardEvent('order', foreign.toObject())
    const nameOnly = await withoutSearch
      .get(`/search/orders?customerName=Chris&sellerId=${otherSellerId}&${filters}`).expect(200)
    const restList = await withoutSearch.get('/api/v1/orders?customerName=Chris').expect(200)
    const publicList = await withoutSearch.get('/public/v1/orders?customerName=Chris').expect(200)
    await withoutSearch.post('/api/v1/service-availability').send({}).expect(404)
    await withoutSearch.post('/public/v1/service-availability').send({}).expect(404)
    const dashboard = await withoutSearch.get('/dashboard/orders?customerName=Chris').expect(200)
    const graph = await withoutSearch.post('/graphql').send({
      query: '{ orders(customerName: "Chris") { data { id customerName } pagination { totalRecords } } }',
    }).expect(200)
    for (const result of [nameOnly.body, restList.body, publicList.body, dashboard.body, graph.body.data.orders]) {
      expect(result.data).toEqual([expect.objectContaining({ id: own.id, customerName: 'Christopher Chen' })])
      expect(result.pagination.totalRecords).toBe(1)
    }
    const literal = await withoutSearch.get('/api/v1/orders').query({ customerName: 'Chris.*' }).expect(200)
    expect(literal.body.data).toEqual([])
    const fallback = await withoutSearch.get('/search/orders').query({ q: 'cOmPaS', sellerId: otherSellerId }).expect(200)
    const fallbackWithShipment = await withoutSearch.get(`/search/orders?q=CEHN&${filters}`).expect(200)
    for (const response of [fallback, fallbackWithShipment]) {
      expect(response.body).toMatchObject({ data: [{ id: own.id }], pagination: { totalRecords: 1 } })
    }
    for (const q of ['comass', 'commpass', 'compess']) {
      const typo = await withoutSearch.get('/search/orders').query({ q, sellerId: otherSellerId }).expect(200)
      expect(typo.body).toMatchObject({ data: [{ id: own.id }], pagination: { totalRecords: 1 } })
    }
    const literalText = await withoutSearch.get('/search/orders').query({ q: 'Chris.*' }).expect(200)
    expect(literalText.body.data).toEqual([])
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
      trackingNumber, labelReference: 'LBL-ORDER-PROJECTION', status: 'LabelCreated',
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
    const response = await list('owner', '/api/v1/dashboard/orders?customerName=ject&pageSize=1').expect(200)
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
    await expect(shipmentRepository.applyCarrierEvent(shipment.trackingNumber, 'parcelpost', ['LabelCreated'], event))
      .resolves.toBeNull()
    const first = await shipmentRepository.applyCarrierEvent(shipment.trackingNumber, shipment.carrierCode, ['LabelCreated'], event)
    const duplicate = await shipmentRepository.applyCarrierEvent(shipment.trackingNumber, shipment.carrierCode, ['LabelCreated'], event)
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
    const trackingUrlTemplate = 'https://shiphub.example/api/v1/tracking?trackingNumber={trackingNumber}'
    const code = `carrier_${suffix.slice(0, 12)}`
    const service = createReferenceService(references, { trackingOrigin: 'https://shiphub.example' })
    const carrier = await service.createCarrier({
      name: `Carrier ${suffix}`, code,
      contactEmail: `carrier-${suffix}@example.test`, phone: '555-0100',
    })
    expect(carrier).toMatchObject({ code, carrierCode: code.toUpperCase(), trackingUrlTemplate })
    expect(await references.getCarrier(carrier.id)).toMatchObject({ trackingUrlTemplate })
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
