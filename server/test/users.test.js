import { jest } from '@jest/globals'
import request from 'supertest'
import { createApp } from '../app.js'
import { createUserService } from '../services/userService.js'

const userId = '65f1a2b3c4d5e6f7890a1234'
const adminKey = 'local-test-admin-key'
const originalAdminKey = process.env.USER_ADMIN_API_KEY

function createUserRepository() {
  const users = new Map()
  return {
    users,
    create: async (data) => {
      const user = {
        _id: userId,
        role: 'user',
        isActive: true,
        isEmailVerified: false,
        lastLogin: null,
        createdAt: new Date('2026-12-05T00:00:00.000Z'),
        updatedAt: new Date('2026-12-05T00:00:00.000Z'),
        ...data,
      }
      users.set(userId, user)
      return user
    },
    findById: async (id) => users.get(id) ?? null,
    update: async (id, changes) => {
      const user = users.get(id)
      if (!user) return null
      Object.assign(user, changes, { updatedAt: new Date('2026-12-06T00:00:00.000Z') })
      return user
    },
    delete: async (id) => {
      const user = users.get(id) ?? null
      users.delete(id)
      return user
    },
    listPage: async (skip, limit) => {
      const allUsers = [...users.values()]
      return {
        users: allUsers.slice(skip, skip + limit),
        totalRecords: allUsers.length,
      }
    },
  }
}

function createTestApp(userService) {
  const orderService = {
    listOrders: async () => ({ data: [], pagination: {} }),
    getOrder: async () => null,
    createOrder: async () => ({ order: {}, replayed: false }),
    updateOrderStatus: async () => ({}),
  }
  const referenceService = {
    listSellers: async () => [],
    getSeller: async () => null,
    createSeller: async () => ({}),
    updateSeller: async () => ({}),
    deleteSeller: async () => {},
    listCarriers: async () => [],
    getCarrier: async () => null,
    createCarrier: async () => ({}),
    updateCarrier: async () => ({}),
    deleteCarrier: async () => {},
  }
  const authService = {
    authenticate: async () => ({
      userId: '65f1a2b3c4d5e6f7890a1234',
      sellerId: 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a',
      role: 'seller',
    }),
    registerSeller: async () => ({}),
    login: async () => ({}),
    currentUser: async () => ({}),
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
  })
}

beforeEach(() => {
  process.env.USER_ADMIN_API_KEY = adminKey
})

afterAll(() => {
  if (originalAdminKey === undefined) {
    delete process.env.USER_ADMIN_API_KEY
  } else {
    process.env.USER_ADMIN_API_KEY = originalAdminKey
  }
})

test('GraphQL user writes and REST reads share data and never return password hashes', async () => {
  const repository = createUserRepository()
  const service = createUserService(repository)
  const app = createTestApp(service)
  const create = await request(app)
    .post('/graphql')
    .set('Authorization', `Bearer ${adminKey}`)
    .send({
      query: `
        mutation CreateUser($input: CreateUserInput!) {
          createUser(input: $input) { id name email role }
        }
      `,
      variables: {
        input: {
          name: 'Test Seller',
          email: 'SELLER@example.com',
          password: 'a-strong-test-password',
        },
      },
    })

  expect(create.body.errors).toBeUndefined()
  expect(create.body.data.createUser).toEqual({
    id: userId,
    name: 'Test Seller',
    email: 'seller@example.com',
    role: 'user',
  })
  expect(repository.users.get(userId).password).not.toBe('a-strong-test-password')
  expect(repository.users.get(userId).password).toMatch(/^scrypt\$/)
  expect(create.text).not.toContain('password')

  const passwordRead = await request(app)
    .post('/graphql')
    .set('Authorization', `Bearer ${adminKey}`)
    .send({ query: `query User($id: ID!) { user(id: $id) { password } }`, variables: { id: userId } })
  expect(passwordRead.body.errors[0].message).toContain(
    'Cannot query field "password"',
  )

  const restList = await request(app)
    .get('/api/v1/users?page=1&pageSize=10')
    .set('Authorization', `Bearer ${adminKey}`)
  expect(restList.body.data[0].id).toBe(userId)
  expect(restList.text).not.toContain('scrypt$')

  const restUpdate = await request(app)
    .patch(`/api/v1/users/${userId}`)
    .set('Authorization', `Bearer ${adminKey}`)
    .send({ name: 'Updated Seller' })
  expect(restUpdate.body.name).toBe('Updated Seller')

  const graphqlRead = await request(app)
    .post('/graphql')
    .set('Authorization', `Bearer ${adminKey}`)
    .send({
      query: `query User($id: ID!) { user(id: $id) { id name email } }`,
      variables: { id: userId },
    })
  expect(graphqlRead.body.data.user.name).toBe('Updated Seller')

  const deleteResult = await request(app)
    .post('/graphql')
    .set('Authorization', `Bearer ${adminKey}`)
    .send({
      query: `mutation DeleteUser($id: ID!) { deleteUser(id: $id) }`,
      variables: { id: userId },
    })
  expect(deleteResult.body.data.deleteUser).toBe(true)
})

test('user management endpoints reject requests without the admin key', async () => {
  const listUsers = jest.fn(async () => ({ data: [], pagination: {} }))
  const app = createTestApp({ listUsers })
  const rest = await request(app).get('/api/v1/users')
  const invalidRest = await request(app)
    .get('/api/v1/users')
    .set('Authorization', 'Bearer incorrect-key')
  const graphql = await request(app)
    .post('/graphql')
    .send({ query: '{ users { data { id } } }' })

  expect(rest.status).toBe(401)
  expect(rest.body.error.code).toBe('UNAUTHORIZED')
  expect(invalidRest.status).toBe(401)
  expect(invalidRest.body.error.code).toBe('UNAUTHORIZED')
  expect(graphql.body.errors[0].extensions.code).toBe('UNAUTHORIZED')
  expect(listUsers).not.toHaveBeenCalled()
})

test('user service validates input and does not permit role changes', async () => {
  const repository = createUserRepository()
  const service = createUserService(repository)

  await expect(
    service.createUser({
      name: 'Test Seller',
      email: 'seller@example.com',
      password: 'password-123',
      role: 'admin',
    }),
  ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
  await expect(
    service.createUser({
      name: 'Test Seller',
      email: 'not-an-email',
      password: 'short',
    }),
  ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
  expect(repository.users.size).toBe(0)
})

test('duplicate emails return a conflict instead of an internal error', async () => {
  const repository = createUserRepository()
  repository.create = async () => {
    const error = new Error('duplicate key')
    error.code = 11000
    throw error
  }
  const service = createUserService(repository)

  await expect(
    service.createUser({
      name: 'Test Seller',
      email: 'seller@example.com',
      password: 'a-strong-test-password',
    }),
  ).rejects.toMatchObject({ status: 409, code: 'DUPLICATE_USER' })
})

test('user administration fails closed when the admin key is not configured', async () => {
  delete process.env.USER_ADMIN_API_KEY
  const app = createTestApp({
    listUsers: async () => ({ data: [], pagination: {} }),
  })
  const response = await request(app).get('/api/v1/users')

  expect(response.status).toBe(503)
  expect(response.body.error.code).toBe('USER_ADMIN_AUTH_NOT_CONFIGURED')
})
