import { jest } from '@jest/globals'
import request from 'supertest'
import { createApp } from '../../app.js'
import { HttpError } from '../../errors.js'
import * as orderService from '../../services/orderService.js'

const order = {
  id: '65f1a2b3c4d5e6f7890a1234',
  orderNumber: 'SH-2026-ABC12345',
  customerName: 'Acme Goods',
  origin: 'Austin, TX',
  destination: 'Dallas, TX',
  status: 'Pending',
  shipmentDate: '2026-12-10',
  estimatedDelivery: '2026-12-12',
  packageCount: 3,
  weightKg: 12.5,
  createdAt: '2026-12-03T08:00:00.000Z',
}
const sellerId = 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a'
const adminAuthorization = 'Bearer test-admin-token'

function createTestApp(overrides = {}) {
  const {
    authService: authServiceOverrides,
    userService: userServiceOverrides,
    rateService: rateServiceOverrides,
    shipmentService: shipmentServiceOverrides,
    ...serviceOverrides
  } = overrides
  const service = {
    listOrders: async () => ({
      data: [order],
      pagination: { page: 1, pageSize: 10, totalRecords: 1, totalPages: 1 },
    }),
    getOrder: async () => order,
    updateOrderStatus: async (_id, input) => ({ ...order, status: input.status }),
    createOrder: async () => ({ order, replayed: false }),
    ...serviceOverrides,
  }
  const referenceService = {
    listSellers: async () => [],
    getSeller: async () => ({}),
    createSeller: async () => ({}),
    updateSeller: async () => ({}),
    deleteSeller: async () => {},
    listCarriers: async () => [],
    getCarrier: async () => ({}),
    createCarrier: async () => ({}),
    updateCarrier: async () => ({}),
    deleteCarrier: async () => {},
  }
  const userService = {
    listUsers: async () => ({ data: [], pagination: {} }),
    getUser: async () => ({}),
    createUser: async () => ({}),
    updateUser: async () => ({}),
    deleteUser: async () => true,
    ...userServiceOverrides,
  }
  const authService = {
    authenticate: async (authorization) =>
      authorization === adminAuthorization
        ? {
            userId: '65f1a2b3c4d5e6f7890a1234',
            sellerId: null,
            role: 'admin',
          }
        : {
            userId: '65f1a2b3c4d5e6f7890a1234',
            sellerId,
            role: 'seller',
          },
    registerSeller: async () => ({}),
    login: async () => ({}),
    currentUser: async () => ({}),
    ...authServiceOverrides,
  }
  const rateService = { getRates: async () => [], selectRate: async () => ({}), ...rateServiceOverrides }
  const shipmentService = {
    getShipment: async () => null,
    createLabel: async () => ({ shipment: {}, replayed: false }),
    processCarrierEvent: async () => ({}),
    ...shipmentServiceOverrides,
  }
  return createApp({
    orderService: service,
    referenceService,
    userService,
    authService,
    rateService,
    shipmentService,
  })
}

describe('versioned order API', () => {
  test('requires a seller bearer token before accessing order routes', async () => {
    const app = createTestApp({
      authService: {
        authenticate: async (authorization) => {
          if (authorization !== 'Bearer valid-seller-token') {
            throw new HttpError(
              401,
              'UNAUTHORIZED',
              'A valid seller bearer token is required.',
            )
          }
          return { sellerId: 'seller-123' }
        },
      },
    })

    const unauthorized = await request(app).get('/api/v1/orders')
    const authorized = await request(app)
      .get('/api/v1/orders')
      .set('Authorization', 'Bearer valid-seller-token')

    expect(unauthorized.status).toBe(401)
    expect(authorized.status).toBe(200)
  })

  test('returns paginated order results', async () => {
    const response = await request(createTestApp()).get('/api/v1/orders?page=1&pageSize=10')

    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      data: [order],
      pagination: { page: 1, pageSize: 10, totalRecords: 1, totalPages: 1 },
    })
  })

  test('passes customer search through to the order listing service', async () => {
    const listOrders = jest.fn(async () => ({
      data: [order],
      pagination: { page: 1, pageSize: 10, totalRecords: 1, totalPages: 1 },
    }))
    const response = await request(createTestApp({ listOrders }))
      .get('/api/v1/orders?customerName=Acme')

    expect(response.status).toBe(200)
    expect(listOrders).toHaveBeenCalledWith(
      { customerName: 'Acme' },
      undefined,
      'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a',
      { searchIndex: undefined },
    )
  })

  test('updates an order status through the status endpoint', async () => {
    const updateOrderStatus = jest.fn(async (_id, input) => ({
      ...order,
      status: input.status,
    }))
    const response = await request(createTestApp({ updateOrderStatus }))
      .patch(`/api/v1/orders/${order.id}/status`)
      .send({ status: 'In Transit' })

    expect(response.status).toBe(200)
    expect(response.body.status).toBe('In Transit')
    expect(updateOrderStatus).toHaveBeenCalledWith(
      order.id,
      { status: 'In Transit' },
      undefined,
      'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a',
    )
  })

  test('creates an order and accepts idempotency keys', async () => {
    const createOrder = jest.fn(async (_body, key) => ({
      order,
      replayed: key === 'same-request' && createOrder.mock.calls.length > 1,
    }))
    const app = createTestApp({ createOrder })

    const first = await request(app)
      .post('/api/v1/orders')
      .set('Authorization', adminAuthorization)
      .set('Idempotency-Key', 'same-request')
      .send({ sellerId, customerName: 'Acme Goods' })
    const replay = await request(app)
      .post('/api/v1/orders')
      .set('Authorization', adminAuthorization)
      .set('Idempotency-Key', 'same-request')
      .send({ sellerId, customerName: 'Acme Goods' })
    expect(first.status).toBe(201)
    expect(first.body.id).toBe(order.id)
    expect(first.headers['idempotency-replayed']).toBe('false')
    expect(replay.status).toBe(200)
    expect(replay.headers['idempotency-replayed']).toBe('true')
    expect(createOrder).toHaveBeenCalledWith(
      { customerName: 'Acme Goods' },
      'same-request',
      undefined,
      sellerId,
    )
  })

  test('shipping ownership always comes from the authenticated seller, not the request body', async () => {
    const selectRate = jest.fn(async (_id, _body, seller) => ({ seller }))
    const createLabel = jest.fn(async (_id, seller) => ({ shipment: { seller }, replayed: false }))
    const responseApp = createTestApp({
      rateService: { selectRate },
      shipmentService: { createLabel },
    })
    const selected = await request(responseApp)
      .post(`/api/v1/orders/${order.id}/rate`)
      .send({ rateId: 'RATE-0123456789abcdef', dimensions: { lengthCm: 1, widthCm: 1, heightCm: 1 }, sellerId: 'attacker-seller' })
    const label = await request(responseApp)
      .post(`/api/v1/orders/${order.id}/shipments/labels`)
      .send({ sellerId: 'attacker-seller' })

    expect(selected.status).toBe(200)
    expect(selectRate).toHaveBeenCalledWith(order.id, expect.any(Object), sellerId)
    expect(createLabel).toHaveBeenCalledWith(order.id, sellerId, expect.any(String))
    expect(label.body).toEqual({ seller: sellerId })
  })

  test('seller tokens cannot create orders', async () => {
    const createOrder = jest.fn(async () => ({ order, replayed: false }))
    const response = await request(createTestApp({ createOrder }))
      .post('/api/v1/orders')
      .set('Authorization', 'Bearer seller-token')
      .send({ sellerId, customerName: 'Acme Goods' })

    expect(response.status).toBe(403)
    expect(response.body.error.code).toBe('FORBIDDEN')
    expect(createOrder).not.toHaveBeenCalled()
  })

  test('admin order-management endpoints reuse the order service', async () => {
    const updateOrder = jest.fn(async () => order)
    const assignOrder = jest.fn(async () => order)
    const deleteOrder = jest.fn(async () => {})
    const app = createTestApp({ updateOrder, assignOrder, deleteOrder })
    const authorization = { Authorization: adminAuthorization }
    const updated = await request(app)
      .put(`/api/v1/orders/${order.id}`)
      .set(authorization)
      .send({ customerName: 'Acme Goods' })
    const reassigned = await request(app)
      .patch(`/api/v1/orders/${order.id}/seller`)
      .set(authorization)
      .send({ sellerId })
    const removed = await request(app)
      .delete(`/api/v1/orders/${order.id}`)
      .set(authorization)

    expect(updated.status).toBe(200)
    expect(updateOrder).toHaveBeenCalledWith(order.id, { customerName: 'Acme Goods' }, undefined, null)
    expect(reassigned.status).toBe(200)
    expect(assignOrder).toHaveBeenCalledWith(order.id, sellerId)
    expect(removed.status).toBe(204)
    expect(deleteOrder).toHaveBeenCalledWith(order.id)
  })

  test('admin order operations reject inactive seller accounts', async () => {
    const createOrder = jest.fn(async () => ({ order, replayed: false }))
    const assignOrder = jest.fn(async () => order)
    const app = createTestApp({
      createOrder,
      assignOrder,
      userService: { getSellerAccount: async () => ({ isActive: false }) },
    })
    const create = await request(app)
      .post('/api/v1/orders')
      .set('Authorization', adminAuthorization)
      .send({ sellerId, customerName: 'Acme Goods' })
    const assign = await request(app)
      .patch(`/api/v1/orders/${order.id}/seller`)
      .set('Authorization', adminAuthorization)
      .send({ sellerId })

    expect(create.status).toBe(409)
    expect(create.body.error.code).toBe('SELLER_ACCOUNT_INACTIVE')
    expect(assign.status).toBe(409)
    expect(assign.body.error.code).toBe('SELLER_ACCOUNT_INACTIVE')
    expect(createOrder).not.toHaveBeenCalled()
    expect(assignOrder).not.toHaveBeenCalled()
  })

  test('uses the consistent error response for invalid requests and missing orders', async () => {
    const app = createTestApp({
      createOrder: async () => {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Order details are invalid.', [
          'customerName is required.',
        ])
      },
      getOrder: async (id) => {
        if (!/^[\da-f]{24}$/i.test(id)) {
          throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
        }
        throw new HttpError(404, 'NOT_FOUND', 'Order not found.')
      },
    })

    const invalid = await request(app)
      .post('/api/v1/orders')
      .set('Authorization', adminAuthorization)
      .send({ sellerId })
    const missing = await request(app).get('/api/v1/orders/65f1a2b3c4d5e6f7890a1234')
    const badId = await request(app).get('/api/v1/orders/not-an-id')

    expect(invalid.status).toBe(400)
    expect(invalid.body.error.code).toBe('VALIDATION_ERROR')
    expect(missing.status).toBe(404)
    expect(missing.body.error.message).toBe('Order not found.')
    expect(badId.status).toBe(400)
    expect(badId.body.error.code).toBe('INVALID_ORDER_ID')
  })

  test('returns a consistent error response for unexpected failures', async () => {
    const originalError = console.error
    console.error = jest.fn()
    try {
      const app = createTestApp({
        listOrders: async () => {
          throw new Error('database connection detail')
        },
      })
      const response = await request(app).get('/api/v1/orders')
      expect(response.status).toBe(500)
      expect(response.body).toEqual({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'An unexpected error occurred.',
        },
      })
      expect(response.text).not.toContain('database connection detail')
    } finally {
      console.error = originalError
    }
  })

  test('returns 503 when a database connection is unavailable', async () => {
    const app = createTestApp({
      listOrders: async () => {
        const error = new Error('database server selection timed out')
        error.name = 'MongoServerSelectionError'
        throw error
      },
    })
    const response = await request(app).get('/api/v1/orders')

    expect(response.status).toBe(503)
    expect(response.body.error.code).toBe('DATABASE_UNAVAILABLE')
  })

  test('returns a consistent error for malformed JSON', async () => {
    const response = await request(createTestApp())
      .post('/api/v1/orders')
      .set('Content-Type', 'application/json')
      .send('{"broken":')

    expect(response.status).toBe(400)
    expect(response.body.error.code).toBe('INVALID_JSON')
  })
})

describe('order service', () => {
  const input = {
    customerName: ' Acme Goods ',
    origin: ' Austin, TX ',
    destination: 'Dallas, TX',
    shipmentDate: '2026-12-10',
    estimatedDelivery: '2026-12-12',
    packageCount: 3,
    weightKg: 12.5,
  }

  function fakeRepository() {
    const orders = []
    let nextId = 1
    return {
      orders,
      listPage: async (skip, limit, sellerId) => {
        const matching = sellerId
          ? orders.filter((item) => item.sellerId === sellerId)
          : orders
        return {
          orders: matching.slice(skip, skip + limit),
          totalRecords: matching.length,
        }
      },
      findById: async (id, sellerId) =>
        orders.find(
          (item) =>
            String(item._id) === id &&
            (!sellerId || item.sellerId === sellerId),
        ) ?? null,
      updateStatus: async (id, status, sellerId) => {
        const existing = orders.find(
          (item) =>
            String(item._id) === id &&
            (!sellerId || item.sellerId === sellerId),
        )
        if (!existing) return null
        existing.status = status
        return existing
      },
      updateDetails: async (id, changes) => {
        const existing = orders.find(
          (item) => String(item._id) === id && item.status === 'Pending',
        )
        if (!existing) return null
        Object.assign(existing, changes)
        return existing
      },
      assignSeller: async (id, sellerId) => {
        const existing = orders.find(
          (item) => String(item._id) === id && item.status === 'Pending',
        )
        if (!existing) return null
        existing.sellerId = sellerId
        return existing
      },
      deleteById: async (id) => {
        const index = orders.findIndex(
          (item) => String(item._id) === id && item.status === 'Pending',
        )
        return index < 0 ? null : orders.splice(index, 1)[0]
      },
      findByIdempotencyKey: async (key, sellerId) =>
        orders.find((item) => item.idempotencyKey === key && item.idempotencySellerId === sellerId) ?? null,
      create: async (data) => {
        const orderDocument = {
          _id: `65f1a2b3c4d5e6f7890a${String(nextId++).padStart(4, '0')}`,
          orderNumber: 'SH-2026-ABC12345',
          status: 'Pending',
          createdAt: new Date('2026-12-03T08:00:00.000Z'),
          ...data,
        }
        orders.push(orderDocument)
        return orderDocument
      },
    }
  }

  test('validates input and rejects invalid shipment dates and values', async () => {
    const repository = fakeRepository()

    await expect(
      orderService.createOrder({ ...input, packageCount: 0 }, undefined, repository),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
    await expect(
      orderService.createOrder({ ...input, weightKg: 0.005 }, undefined, repository),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
    await expect(
      orderService.createOrder({ ...input, status: 'Delivered' }, undefined, repository),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
    await expect(
      orderService.createOrder(
        { ...input, estimatedDelivery: '2026-12-09' },
        undefined,
        repository,
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
    expect(repository.orders).toHaveLength(0)
  })

  test('returns the original order for duplicate idempotency keys', async () => {
    const repository = fakeRepository()

    const created = await orderService.createOrder(input, 'create-123', repository)
    const replayed = await orderService.createOrder(input, 'create-123', repository)

    expect(created.replayed).toBe(false)
    expect(replayed.replayed).toBe(true)
    expect(replayed.order.id).toBe(created.order.id)
    expect(repository.orders).toHaveLength(1)
  })

  test('normalizes an empty selected-rate subdocument to null on creation', async () => {
    const repository = fakeRepository()
    repository.create = async (data) => ({
      _id: '65f1a2b3c4d5e6f7890a1234',
      orderNumber: 'SH-2026-ABC12345',
      status: 'Pending',
      createdAt: new Date('2026-12-03T08:00:00.000Z'),
      selectedRate: {},
      ...data,
    })

    const created = await orderService.createOrder(input, undefined, repository)

    expect(created.order.selectedRate).toBeNull()
  })

  test('seller order lists and lookups stay isolated by owner', async () => {
    const repository = fakeRepository()
    const first = await orderService.createOrder(
      input,
      undefined,
      repository,
      'seller-one',
    )
    const second = await orderService.createOrder(
      { ...input, destination: 'Houston, TX' },
      undefined,
      repository,
      'seller-two',
    )

    const firstSellerOrders = await orderService.listOrders(
      {},
      repository,
      'seller-one',
    )
    expect(firstSellerOrders.data.map((item) => item.id)).toEqual([
      first.order.id,
    ])
    await expect(
      orderService.getOrder(second.order.id, repository, 'seller-one'),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
  })

  test('rejects reusing an idempotency key with different content', async () => {
    const repository = fakeRepository()
    await orderService.createOrder(input, 'create-456', repository)

    await expect(
      orderService.createOrder(
        { ...input, destination: 'Houston, TX' },
        'create-456',
        repository,
      ),
    ).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' })
  })

  test('handles simultaneous creates with the same idempotency key', async () => {
    const repository = fakeRepository()
    const create = repository.create
    repository.create = async (data) => {
      if (repository.orders.some((item) => item.idempotencyKey === data.idempotencyKey &&
        item.idempotencySellerId === data.idempotencySellerId)) {
        const error = new Error('duplicate key')
        error.code = 11000
        throw error
      }
      return create(data)
    }

    const results = await Promise.all([
      orderService.createOrder(input, 'concurrent-123', repository),
      orderService.createOrder(input, 'concurrent-123', repository),
    ])

    expect(results.map((result) => result.replayed).sort()).toEqual([false, true])
    expect(repository.orders).toHaveLength(1)
  })

  test('validates order identifiers and reports missing records', async () => {
    const repository = fakeRepository()
    await expect(orderService.getOrder('not-valid', repository)).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_ORDER_ID',
    })
    await expect(
      orderService.getOrder('65f1a2b3c4d5e6f7890a1234', repository),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
  })

  test('enforces pagination defaults and maximum page size', async () => {
    const repository = fakeRepository()
    const result = await orderService.listOrders({}, repository)
    expect(result.pagination).toEqual({
      page: 1,
      pageSize: 10,
      totalRecords: 0,
      totalPages: 0,
    })
    await expect(
      orderService.listOrders({ pageSize: '101' }, repository),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_PAGINATION' })
  })

  test('trims and validates customer search before listing matching orders', async () => {
    const listPage = jest.fn(async () => ({ orders: [], totalRecords: 0 }))
    const repository = { listPage }
    const searchCustomerName = jest.fn(async () => [order.id])
    const searchIndex = { searchCustomerName }

    await orderService.listOrders({ customerName: '  Acme  ' }, repository, sellerId, { searchIndex })

    expect(searchCustomerName).toHaveBeenCalledTimes(1)
    expect(searchCustomerName).toHaveBeenCalledWith('Acme', sellerId)
    expect(listPage).toHaveBeenCalledWith(0, 10, sellerId, undefined, [order.id])
    await expect(
      orderService.listOrders({ customerName: ['Acme'] }, repository),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_SEARCH' })
    await expect(
      orderService.listOrders({ customerName: 'a'.repeat(121) }, repository),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_SEARCH' })
    await expect(
      orderService.listOrders({ customerName: 'Acme' }, repository, sellerId),
    ).rejects.toMatchObject({ status: 503, code: 'ORDER_SEARCH_UNAVAILABLE' })
  })

  test('updates valid statuses and rejects invalid or missing orders', async () => {
    const repository = fakeRepository()
    const created = await orderService.createOrder(input, undefined, repository)
    const updated = await orderService.updateOrderStatus(
      created.order.id,
      { status: 'In Transit' },
      repository,
    )

    expect(updated.status).toBe('In Transit')
    await expect(
      orderService.updateOrderStatus(
        created.order.id,
        { status: 'On the way' },
        repository,
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
    await expect(
      orderService.updateOrderStatus(
        'not-an-id',
        { status: 'Delivered' },
        repository,
      ),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_ORDER_ID' })
    await expect(
      orderService.updateOrderStatus(
        '65f1a2b3c4d5e6f7890a9999',
        { status: 'Delivered' },
        repository,
      ),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
  })

  test('supports validated admin edits, seller reassignment, and deletion', async () => {
    const repository = fakeRepository()
    const created = await orderService.createOrder(input, undefined, repository)
    const updated = await orderService.updateOrder(
      created.order.id,
      { ...input, customerName: 'Updated customer' },
      repository,
    )
    expect(updated.customerName).toBe('Updated customer')

    const assigned = await orderService.assignOrder(
      created.order.id,
      sellerId,
      repository,
    )
    expect(assigned.sellerId).toBe(sellerId)
    await expect(
      orderService.assignOrder(created.order.id, 'not-a-uuid', repository),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_SELLER_ID' })

    await orderService.deleteOrder(created.order.id, repository)
    expect(repository.orders).toHaveLength(0)
  })

  test('rejects edits, reassignment, and deletion after an order progresses', async () => {
    const repository = fakeRepository()
    const created = await orderService.createOrder(input, undefined, repository)
    repository.orders[0].status = 'In Transit'

    await expect(
      orderService.updateOrder(created.order.id, input, repository),
    ).rejects.toMatchObject({ status: 409, code: 'ORDER_NOT_EDITABLE' })
    await expect(
      orderService.assignOrder(created.order.id, sellerId, repository),
    ).rejects.toMatchObject({ status: 409, code: 'ORDER_NOT_ASSIGNABLE' })
    await expect(
      orderService.deleteOrder(created.order.id, repository),
    ).rejects.toMatchObject({ status: 409, code: 'ORDER_NOT_DELETABLE' })
  })
})
