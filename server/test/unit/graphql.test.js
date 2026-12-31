import { jest } from '@jest/globals'
import request from 'supertest'
import { createApp } from '../../app.js'
import { HttpError } from '../../errors.js'

const adminAuthorization = 'Bearer test-graphql-admin-key'
process.env.USER_ADMIN_API_KEY = 'test-graphql-admin-key'

const order = {
  id: '65f1a2b3c4d5e6f7890a1234',
  sellerId: 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a',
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

function createTestApp(overrides = {}) {
  const orderService = {
    listOrders: async () => ({
      data: [order],
      pagination: { page: 1, pageSize: 10, totalRecords: 1, totalPages: 1 },
    }),
    getOrder: async () => order,
    createOrder: async () => ({ order, replayed: false }),
    updateOrderStatus: async (_id, { status }) => ({ ...order, status }),
    ...overrides.orderService,
  }
  const referenceService = {
    listSellers: async () => [
      {
        id: 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a',
        name: 'Acme Goods',
        email: 'sales@acme.example',
        address: 'Austin, TX',
        carrierId: null,
        carrierName: null,
        createdAt: new Date('2026-12-03T08:00:00.000Z'),
        updatedAt: new Date('2026-12-03T08:00:00.000Z'),
      },
    ],
    getSeller: async (id) => ({
      id,
      name: 'Acme Goods',
      email: 'sales@acme.example',
    }),
    createSeller: async () => ({}),
    updateSeller: async () => ({}),
    deleteSeller: async () => {},
    listCarriers: async () => [],
    getCarrier: async () => ({}),
    createCarrier: async () => ({}),
    updateCarrier: async () => ({}),
    deleteCarrier: async () => {},
    ...overrides.referenceService,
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
    authenticate: async (authorization) =>
      authorization === 'Bearer test-admin-jwt'
        ? {
            userId: '65f1a2b3c4d5e6f7890a1234',
            sellerId: null,
            role: 'admin',
          }
        : {
            userId: '65f1a2b3c4d5e6f7890a1234',
            sellerId: 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a',
            role: 'seller',
          },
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
  }
  return createApp({
    orderService,
    referenceService,
    userService,
    authService,
    rateService,
    shipmentService,
    userAdminApiKey: overrides.userAdminApiKey,
  })
}

describe('GraphQL API', () => {
  test('returns only selected order fields and forwards pagination arguments', async () => {
    const listOrders = jest.fn(async () => ({
      data: [order],
      pagination: { page: 2, pageSize: 5, totalRecords: 6, totalPages: 2 },
    }))
    const response = await request(createTestApp({ orderService: { listOrders } }))
      .post('/graphql')
      .send({
        query: `
          query Orders($page: Int!, $pageSize: Int!) {
            orders(page: $page, pageSize: $pageSize) {
              data { id customerName seller { id name } }
              pagination { page totalRecords }
            }
          }
        `,
        variables: { page: 2, pageSize: 5 },
      })

    expect(response.status).toBe(200)
    expect(response.body.errors).toBeUndefined()
    expect(response.body.data.orders).toEqual({
      data: [{
        id: order.id,
        customerName: order.customerName,
        seller: {
          id: 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a',
          name: 'Acme Goods',
        },
      }],
      pagination: { page: 2, totalRecords: 6 },
    })
    expect(listOrders).toHaveBeenCalledWith({
      page: 2,
      pageSize: 5,
    }, undefined, 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a')
  })

  test('loads seller account activity with seller details', async () => {
    const response = await request(createTestApp({
      userService: { getSellerAccount: async () => ({ isActive: true }) },
    }))
      .post('/graphql')
      .set('Authorization', adminAuthorization)
      .send({
        query: '{ sellers { id name email carrierName isActive createdAt updatedAt } }',
      })

    expect(response.status).toBe(200)
    expect(response.body.data.sellers).toEqual([
      {
        id: 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a',
        name: 'Acme Goods',
        email: 'sales@acme.example',
        carrierName: null,
        isActive: true,
        createdAt: '2026-12-03T08:00:00.000Z',
        updatedAt: '2026-12-03T08:00:00.000Z',
      },
    ])
  })

  test('keeps seller activity consistent between seller queries and nested order sellers', async () => {
    const sellerId = order.sellerId
    const getSellerAccount = jest.fn(async () => ({ isActive: false }))
    const sellerRecord = {
      id: sellerId,
      name: 'Acme Goods',
      email: 'sales@acme.example',
      isActive: true,
      createdAt: new Date('2026-12-03T08:00:00.000Z'),
      updatedAt: new Date('2026-12-03T08:00:00.000Z'),
    }
    const app = createTestApp({
      referenceService: {
        listSellers: async () => [sellerRecord],
        getSellersByIds: async (ids) => ids.map(() => sellerRecord),
      },
      userService: { getSellerAccount },
    })
    const response = await request(app)
      .post('/graphql')
      .set('Authorization', 'Bearer test-admin-jwt')
      .send({
        query: `{
          sellers { id isActive }
          orders { data { seller { id isActive } } }
        }`,
      })

    expect(response.body.errors).toBeUndefined()
    expect(response.body.data.sellers[0].isActive).toBe(false)
    expect(response.body.data.orders.data[0].seller.isActive).toBe(false)
    expect(getSellerAccount).toHaveBeenCalledTimes(1)
  })

  test('protects seller details behind user-admin authorization', async () => {
    const response = await request(createTestApp())
      .post('/graphql')
      .send({ query: '{ sellers { id email } }' })

    expect(response.body.errors[0].extensions.code).toBe('FORBIDDEN')
  })

  test('uses the injected admin key for GraphQL user deletion', async () => {
    const previousKey = process.env.USER_ADMIN_API_KEY
    delete process.env.USER_ADMIN_API_KEY
    try {
      const injectedKey = 'mounted-admin-key-for-graphql-delete'
      const app = createTestApp({
        userAdminApiKey: injectedKey,
        userService: { deleteUser: async () => true },
      })
      const response = await request(app)
        .post('/graphql')
        .set('Authorization', `Bearer ${injectedKey}`)
        .send({
          query: 'mutation { deleteUser(id: "65f1a2b3c4d5e6f7890a1234") }',
        })

      expect(response.body.errors).toBeUndefined()
      expect(response.body.data.deleteUser).toBe(true)
    } finally {
      if (previousKey === undefined) delete process.env.USER_ADMIN_API_KEY
      else process.env.USER_ADMIN_API_KEY = previousKey
    }
  })

  test('reuses order creation and status-update business logic', async () => {
    const createOrder = jest.fn(async () => ({ order, replayed: false }))
    const updateOrderStatus = jest.fn(async (_id, { status }) => ({
      ...order,
      status,
    }))
    const app = createTestApp({
      orderService: { createOrder, updateOrderStatus },
      authService: {
        authenticate: async (authorization) =>
          authorization === 'Bearer test-admin-jwt'
            ? {
                userId: '65f1a2b3c4d5e6f7890a1234',
                sellerId: null,
                role: 'admin',
              }
            : {
                userId: '65f1a2b3c4d5e6f7890a1234',
                sellerId: 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a',
                role: 'seller',
              },
      },
    })
    const input = {
      customerName: order.customerName,
      origin: order.origin,
      destination: order.destination,
      shipmentDate: order.shipmentDate,
      estimatedDelivery: order.estimatedDelivery,
      packageCount: order.packageCount,
      weightKg: order.weightKg,
    }

    const created = await request(app)
      .post('/graphql')
      .send({
        query: `
          mutation CreateOrder($input: CreateOrderInput!) {
            createOrder(
              input: $input,
              sellerId: "a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a",
              idempotencyKey: "graphql-create-1"
            ) {
              id orderNumber
            }
          }
        `,
        variables: { input },
      })
      .set('Authorization', 'Bearer test-admin-jwt')
    const updated = await request(app)
      .post('/graphql')
      .send({
        query: `
          mutation UpdateOrder($id: ID!, $status: String!) {
            updateOrderStatus(id: $id, status: $status) { id status }
          }
        `,
        variables: { id: order.id, status: 'In Transit' },
      })

    expect(created.body.data.createOrder).toEqual({
      id: order.id,
      orderNumber: order.orderNumber,
    })
    expect(createOrder).toHaveBeenCalledWith(
      input,
      'graphql-create-1',
      undefined,
      'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a',
    )
    expect(updated.body.data.updateOrderStatus.status).toBe('In Transit')
    expect(updateOrderStatus).toHaveBeenCalledWith(order.id, {
      status: 'In Transit',
    }, undefined, 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a')
  })

  test('returns safe invalid-ID and missing-record service errors', async () => {
    const app = createTestApp({
      orderService: {
        getOrder: async (id) => {
          if (id === 'invalid') {
            throw new HttpError(
              400,
              'INVALID_ORDER_ID',
              'Order ID must be a valid identifier.',
            )
          }
          throw new HttpError(404, 'NOT_FOUND', 'Order not found.')
        },
      },
    })
    const invalid = await request(app)
      .post('/graphql')
      .send({ query: '{ order(id: "invalid") { id } }' })
    const missing = await request(app)
      .post('/graphql')
      .send({ query: '{ order(id: "65f1a2b3c4d5e6f7890a1234") { id } }' })

    expect(invalid.body.data.order).toBeNull()
    expect(invalid.body.errors[0].extensions.code).toBe('INVALID_ORDER_ID')
    expect(missing.body.data.order).toBeNull()
    expect(missing.body.errors[0].message).toBe('Order not found.')
    expect(missing.body.errors[0].extensions.code).toBe('NOT_FOUND')
  })

  test('does not expose unexpected resolver error messages', async () => {
    const originalError = console.error
    console.error = jest.fn()
    try {
      const app = createTestApp({
        orderService: {
          getOrder: async () => {
            throw new Error('database connection detail')
          },
        },
      })
      const response = await request(app)
        .post('/graphql')
        .send({ query: '{ order(id: "65f1a2b3c4d5e6f7890a1234") { id } }' })

      expect(response.body.errors[0].message).toBe(
        'An unexpected error occurred.',
      )
      expect(response.body.errors[0].extensions.code).toBe('INTERNAL_ERROR')
      expect(response.text).not.toContain('database connection detail')
    } finally {
      console.error = originalError
    }
  })

  test('rejects a request without a query string', async () => {
    const response = await request(createTestApp())
      .post('/graphql')
      .send({ variables: {} })

    expect(response.status).toBe(400)
    expect(response.body.errors[0].message).toBe(
      'A GraphQL query string is required.',
    )
  })

  test('rejects operations deeper than the configured GraphQL limit', async () => {
    const response = await request(createTestApp())
      .post('/graphql')
      .send({
        query: '{ __schema { types { fields { type { ofType { ofType { name } } } } } } }',
      })

    expect(response.body.errors[0].extensions.code).toBe('GRAPHQL_DEPTH_LIMIT_EXCEEDED')
  })

  test('limits the aggregate cost of aliased list selections before execution', async () => {
    const fields = Array.from({ length: 60 }, (_, index) => `list${index}: orders { data { id } }`).join(' ')
    const response = await request(createTestApp()).post('/graphql').send({ query: `{ ${fields} }` })
    expect(response.body.errors[0].extensions.code).toBe('GRAPHQL_COST_LIMIT_EXCEEDED')
  })

  test('batches seller relationship lookups once per request', async () => {
    const secondSellerId = 'b7f74b15-b2e1-4d3b-ae28-78ca9724ef7a'
    const getSellersByIds = jest.fn(async (ids) => ids.map((id) => ({
      id,
      name: id === secondSellerId ? 'Second Seller' : 'Acme Goods',
      email: 'sales@acme.example',
    })))
    const getSellerStatuses = jest.fn(async (ids) => ids.map((sellerId) => ({ sellerId, isActive: sellerId !== secondSellerId })))
    const app = createTestApp({
      orderService: {
        listOrders: async () => ({
          data: [order, { ...order, id: '65f1a2b3c4d5e6f7890a9876', sellerId: secondSellerId }],
          pagination: { page: 1, pageSize: 10, totalRecords: 2, totalPages: 1 },
        }),
      },
      referenceService: { getSellersByIds },
      userService: { getSellerStatuses },
    })
    const response = await request(app)
      .post('/graphql')
      .set('Authorization', 'Bearer test-admin-jwt')
      .send({ query: '{ orders { data { id seller { id name isActive } } } }' })

    expect(response.body.errors).toBeUndefined()
    expect(response.body.data.orders.data.map(({ seller }) => seller.name)).toEqual([
      'Acme Goods',
      'Second Seller',
    ])
    expect(getSellersByIds).toHaveBeenCalledTimes(1)
    expect(getSellersByIds).toHaveBeenCalledWith([order.sellerId, secondSellerId])
    expect(getSellerStatuses).toHaveBeenCalledTimes(1)
    expect(response.body.data.orders.data.map(({ seller }) => seller.isActive)).toEqual([true, false])
  })
})
