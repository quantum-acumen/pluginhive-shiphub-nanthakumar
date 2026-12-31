import { jest } from '@jest/globals'
import request from 'supertest'
import { createApp } from '../../app.js'
import { createReferenceRepository } from '../../repositories/referenceRepository.js'
import { createReferenceService } from '../../services/referenceService.js'
import { createShipmentService } from '../../services/shipmentService.js'
import { HttpError } from '../../errors.js'

const sellerId = 'c0a80101-0000-4000-8000-000000000001'
const carrierId = 'c0a80101-0000-4000-8000-000000000002'
const adminAuthorization = 'Bearer test-reference-admin-key'
process.env.USER_ADMIN_API_KEY = 'test-reference-admin-key'

function referenceRepository() {
  const sellers = new Map()
  const carriers = new Map()
  return {
    sellers,
    carriers,
    listSellers: async () => [...sellers.values()],
    getSeller: async (id) => sellers.get(id) ?? null,
    createSeller: async (seller) => {
      const saved = { id: sellerId, ...seller }
      sellers.set(sellerId, saved)
      return saved
    },
    updateSeller: async (id, changes) => {
      const current = sellers.get(id)
      if (!current) return null
      const updated = { ...current, ...changes }
      sellers.set(id, updated)
      return updated
    },
    deleteSeller: async (id) => sellers.delete(id),
    listCarriers: async () => [...carriers.values()],
    getCarrier: async (id) => carriers.get(id) ?? null,
    createCarrier: async (carrier) => {
      const saved = { id: carrierId, ...carrier, sellerCount: 0 }
      carriers.set(carrierId, saved)
      return saved
    },
    updateCarrier: async (id, changes) => {
      const current = carriers.get(id)
      if (!current) return null
      const updated = { ...current, ...changes }
      carriers.set(id, updated)
      return updated
    },
    deleteCarrier: async (id) => carriers.delete(id),
  }
}

function createTestApp(referenceService, overrides = {}) {
  const orderService = {
    listOrders: async () => ({ data: [], pagination: {} }),
    getOrder: async () => ({}),
    createOrder: async () => ({ order: {}, replayed: false }),
  }
  const userService = {
    listUsers: async () => ({ data: [], pagination: {} }),
    getUser: async () => ({}),
    createUser: async () => ({}),
    updateUser: async () => ({}),
    deleteUser: async () => true,
    ...overrides.userService,
  }
  const authService = {
    authenticate: async () => ({
      userId: '65f1a2b3c4d5e6f7890a1234',
      sellerId: 'c0a80101-0000-4000-8000-000000000001',
      role: 'seller',
    }),
    registerSeller: async () => ({}),
    login: async () => ({}),
    currentUser: async () => ({}),
    ...overrides.authService,
  }
  const rateService = { getRates: async () => [], selectRate: async () => ({}) }
  const shipmentService = {
    getShipment: async () => null,
    createLabel: async () => ({ shipment: {}, replayed: false }),
    processCarrierEvent: async () => ({}),
    ...overrides.shipmentService,
  }
  return createApp({
    orderService,
    referenceService,
    userService,
    authService,
    rateService,
    shipmentService,
  })
}

test('seller and carrier APIs expose list and CRUD routes', async () => {
  const service = createReferenceService(referenceRepository())
  const app = createTestApp(service)
  const carrier = await request(app)
    .post('/api/v1/carriers')
    .set('Authorization', adminAuthorization)
    .send({ name: 'Parcel Path', code: 'PARCEL_PATH', trackingUrlTemplate: 'https://parcel.example/track/{trackingNumber}', phone: '555-0101' })
  const seller = await request(app)
    .post('/api/v1/sellers')
    .set('Authorization', adminAuthorization)
    .send({
      name: 'Acme Goods',
      email: 'SELLER@EXAMPLE.COM',
      carrierId,
    })
  const update = await request(app)
    .patch(`/api/v1/sellers/${sellerId}`)
    .set('Authorization', adminAuthorization)
    .send({ address: 'Austin, TX' })
  const list = await request(app)
    .get('/api/v1/carriers')
    .set('Authorization', adminAuthorization)
  const removed = await request(app)
    .delete(`/api/v1/sellers/${sellerId}`)
    .set('Authorization', adminAuthorization)

  expect(carrier.status).toBe(201)
  expect(carrier.body).toMatchObject({
    code: 'parcel_path',
    trackingUrlTemplate: 'https://parcel.example/track/{trackingNumber}',
    hasRateIntegration: false,
  })
  expect(seller.status).toBe(201)
  expect(seller.body.email).toBe('seller@example.com')
  expect(update.status).toBe(200)
  expect(update.body.address).toBe('Austin, TX')
  expect(list.body.data[0].name).toBe('Parcel Path')
  expect(removed.status).toBe(204)
})

test('reference APIs reject invalid records and identifiers', async () => {
  const service = createReferenceService(referenceRepository())
  const app = createTestApp(service)

  const invalidSeller = await request(app)
    .post('/api/v1/sellers')
    .set('Authorization', adminAuthorization)
    .send({ name: 'Acme', email: 'not-an-email' })
  const invalidId = await request(app)
    .get('/api/v1/carriers/not-a-uuid')
    .set('Authorization', adminAuthorization)

  expect(invalidSeller.status).toBe(400)
  expect(invalidSeller.body.error.code).toBe('VALIDATION_ERROR')
  expect(invalidId.status).toBe(400)
  expect(invalidId.body.error.code).toBe('INVALID_ID')
})

test('reference APIs reject seller tokens', async () => {
  const app = createTestApp(createReferenceService(referenceRepository()))
  const response = await request(app).get('/api/v1/sellers')

  expect(response.status).toBe(403)
  expect(response.body.error.code).toBe('FORBIDDEN')
})

test('reference APIs accept Admin JWTs and reject Seller JWTs', async () => {
  const app = createTestApp(createReferenceService(referenceRepository()), {
    authService: {
      authenticate: async (authorization) => ({
        userId: '65f1a2b3c4d5e6f7890a1234',
        sellerId: null,
        role: authorization === 'Bearer admin-jwt' ? 'admin' : 'seller',
      }),
    },
  })

  const admin = await request(app)
    .get('/api/v1/sellers')
    .set('Authorization', 'Bearer admin-jwt')
  const seller = await request(app)
    .get('/api/v1/sellers')
    .set('Authorization', 'Bearer seller-jwt')

  expect(admin.status).toBe(200)
  expect(seller.status).toBe(403)
})

test('admin seller management creates linked accounts and deactivates them safely', async () => {
  const service = createReferenceService(referenceRepository())
  let account = null
  const userService = {
    getSellerAccount: async () => account,
    setSellerActive: async (_sellerId, isActive) => {
      account = { isActive }
      return account
    },
  }
  const authService = {
    registerSeller: async (input) => {
      const seller = await service.createSeller({
        name: input.name,
        email: input.email,
        address: input.address ?? null,
      })
      account = { isActive: true }
      return { user: { sellerId: seller.id } }
    },
  }
  const app = createTestApp(service, { userService, authService })

  const created = await request(app)
    .post('/api/v1/sellers')
    .set('Authorization', adminAuthorization)
    .send({
      name: 'Acme Seller',
      email: 'account@example.com',
      password: 'seller-password-123',
    })
  const deactivated = await request(app)
    .patch(`/api/v1/sellers/${sellerId}`)
    .set('Authorization', adminAuthorization)
    .send({ isActive: false })
  const listed = await request(app)
    .get('/api/v1/sellers')
    .set('Authorization', adminAuthorization)

  expect(created.status).toBe(201)
  expect(created.body).toMatchObject({ id: sellerId, isActive: true })
  expect(created.body.token).toBeUndefined()
  expect(deactivated.body.isActive).toBe(false)
  expect(listed.body.data[0].isActive).toBe(false)
})

test('reference service returns 404 for a valid but missing record', async () => {
  const service = createReferenceService(referenceRepository())
  await expect(
    service.getSeller('c0a80101-0000-4000-8000-000000000099'),
  ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
})

test('carrier listing query uses the active seller assignments for grouped counts', async () => {
  const pool = { query: jest.fn(async () => ({ rows: [] })) }
  const repository = createReferenceRepository(pool)
  await repository.listCarriers()

  expect(pool.query).toHaveBeenCalledWith(
    expect.stringContaining('LEFT JOIN seller_carriers'),
  )
  expect(pool.query).toHaveBeenCalledWith(
    expect.stringContaining('GROUP BY c.id'),
  )
})

test('seller carrier listing is based on the authenticated seller and allows no carrier administration', async () => {
  const permitted = [{ id: carrierId, code: 'portal_carrier', name: 'Portal Carrier' }]
  const repository = {
    ...referenceRepository(),
    listPermittedCarriers: jest.fn(async () => permitted),
  }
  const api = request(createTestApp(createReferenceService(repository)))
  const sellerAuthorization = 'Bearer seller-token'

  const result = await api.get('/api/v1/carriers/permitted?sellerId=ignored')
    .set('Authorization', sellerAuthorization).expect(200)
  expect(result.body.data).toEqual([{ ...permitted[0], hasRateIntegration: false }])
  expect(repository.listPermittedCarriers).toHaveBeenCalledWith(sellerId, { includeServices: true })
  await api.get('/api/v1/carriers').set('Authorization', sellerAuthorization).expect(403)
  await api.patch(`/api/v1/carriers/${carrierId}`).set('Authorization', sellerAuthorization)
    .send({ isActive: false }).expect(403)
})


test.each([
  null,
  'https://parcel.example/track',
  'http://parcel.example/{trackingNumber}',
  'https://{trackingNumber}.example/track',
  'https://parcel.example/{trackingNumber}?repeat={trackingNumber}',
])('carrier API rejects invalid tracking URL templates (%s)', async (trackingUrlTemplate) => {
  const api = request(createTestApp(createReferenceService(referenceRepository())))
  const response = await api.post('/api/v1/carriers').set('Authorization', adminAuthorization)
    .send({ name: 'Parcel Path', code: 'parcel_path', trackingUrlTemplate }).expect(400)
  expect(response.body.error.details).toEqual([expect.stringContaining('trackingUrlTemplate')])
})

test('carrier creation requires a code', async () => {
  const api = request(createTestApp(createReferenceService(referenceRepository())))
  const response = await api.post('/api/v1/carriers').set('Authorization', adminAuthorization)
    .send({ name: 'Parcel Path' }).expect(400)
  expect(response.body.error.details).toEqual(['code is required.'])
})

test('creates a ShipHub tracking template and resolves it within the authenticated seller scope', async () => {
  const repository = referenceRepository()
  const service = createReferenceService(repository, { trackingOrigin: 'https://shiphub.example' })
  const shipment = { trackingNumber: 'TRK-TEST-1', sellerId, orderId: 'test-order', status: 'InTransit',
    createdAt: new Date(), updatedAt: new Date() }
  const shipmentService = createShipmentService({ repository: {
    findByTrackingNumber: async (number, owner) =>
      number === shipment.trackingNumber && (owner === undefined || owner === sellerId) ? shipment : null,
  } })
  const api = request(createTestApp(service, { shipmentService, authService: {
    authenticate: async (header) => {
      if (!header) throw new HttpError(401, 'UNAUTHORIZED', 'Sign in.')
      if (header === 'Bearer admin-session') return { role: 'admin' }
      return { role: 'seller', sellerId: header === 'Bearer owner-session' ? sellerId : 'other-seller' }
    },
  } }))
  const { body: carrier } = await api.post('/api/v1/carriers').set('Authorization', adminAuthorization)
    .send({ name: 'Parcel Path', code: 'parcel_path' }).expect(201)
  expect(carrier.trackingUrlTemplate).toBe('https://shiphub.example/api/v1/tracking?trackingNumber={trackingNumber}')
  expect(repository.carriers.get(carrier.id).trackingUrlTemplate).toBe(carrier.trackingUrlTemplate)
  const lookup = new URL(carrier.trackingUrlTemplate.replace('{trackingNumber}', encodeURIComponent(shipment.trackingNumber)))
  const path = lookup.pathname + lookup.search
  await api.get(path).expect(401)
  await api.get(path).set('Authorization', 'Bearer other-session').expect(404)
  await api.get(path).set('Authorization', 'Bearer admin-session').expect(200)
  const result = await api.get(path).set('Authorization', 'Bearer owner-session').expect('Cache-Control', 'private, no-store').expect(200)
  expect(result.body).toMatchObject({ trackingNumber: shipment.trackingNumber, status: 'InTransit' })
  await api.get(path + '&trackingNumber=EXTRA').set('Authorization', 'Bearer owner-session').expect(400)
})
