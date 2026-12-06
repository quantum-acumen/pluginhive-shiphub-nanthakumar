import { createAuthService } from '../services/authService.js'
import { createUserService } from '../services/userService.js'
import { verifySellerToken } from '../utils/jwt.js'

const sellerId = 'c0a80101-0000-4000-8000-000000000001'
const userId = '65f1a2b3c4d5e6f7890a1234'
const secret = 'a-test-jwt-secret-that-is-at-least-32-bytes-long'

function createRepositories() {
  const users = new Map()
  const sellers = new Map()
  const userRepository = {
    findByEmail: async (email) =>
      [...users.values()].find((user) => user.email === email) ?? null,
    findCredentialsByEmail: async (email) =>
      [...users.values()].find((user) => user.email === email) ?? null,
    findById: async (id) => users.get(id) ?? null,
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
  }
  const referenceService = {
    createSeller: async (input) => {
      const seller = { id: sellerId, ...input }
      sellers.set(sellerId, seller)
      return seller
    },
    getSeller: async (id) => sellers.get(id),
    deleteSeller: async (id) => sellers.delete(id),
  }
  return { users, sellers, userRepository, referenceService }
}

test('seller registration, login, and JWT authentication use the linked seller account', async () => {
  const { users, userRepository, referenceService } = createRepositories()
  const userService = createUserService(userRepository)
  const authService = createAuthService({
    userService,
    referenceService,
    users: userRepository,
    secret,
  })

  const registered = await authService.registerSeller({
    name: 'Acme Seller',
    email: 'SELLER@example.com',
    password: 'seller-password-123',
    address: 'Austin, TX',
  })
  expect(registered.user).toMatchObject({
    id: userId,
    email: 'seller@example.com',
    role: 'seller',
    sellerId,
  })
  expect(registered.user.password).toBeUndefined()
  expect(users.get(userId).password).not.toBe('seller-password-123')
  expect(verifySellerToken(registered.token, secret)).toMatchObject({
    sub: userId,
    sellerId,
    role: 'seller',
  })

  const authenticated = await authService.authenticate(
    `Bearer ${registered.token}`,
  )
  expect(authenticated).toEqual({ userId, sellerId, role: 'seller' })

  const loggedIn = await authService.login({
    email: 'seller@example.com',
    password: 'seller-password-123',
  })
  expect(loggedIn.token).toBeTruthy()
  await expect(
    authService.login({
      email: 'seller@example.com',
      password: 'incorrect-password',
    }),
  ).rejects.toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' })
})

test('seller JWT rejects tampered tokens and disabled or deleted sellers', async () => {
  const { users, userRepository, referenceService } = createRepositories()
  const userService = createUserService(userRepository)
  const authService = createAuthService({
    userService,
    referenceService,
    users: userRepository,
    secret,
  })
  const result = await authService.registerSeller({
    name: 'Acme Seller',
    email: 'seller@example.com',
    password: 'seller-password-123',
  })

  await expect(
    authService.authenticate(`Bearer ${result.token.slice(0, -1)}x`),
  ).rejects.toMatchObject({ status: 401, code: 'UNAUTHORIZED' })

  users.get(userId).isActive = false
  await expect(
    authService.authenticate(`Bearer ${result.token}`),
  ).rejects.toMatchObject({ status: 401, code: 'UNAUTHORIZED' })
})

test('registration rolls back the seller row when user creation fails', async () => {
  const { userRepository, referenceService, sellers } = createRepositories()
  const authService = createAuthService({
    userService: {
      createSellerUser: async () => {
        throw new Error('Mongo write failed')
      },
    },
    referenceService,
    users: userRepository,
    secret,
  })

  await expect(
    authService.registerSeller({
      name: 'Acme Seller',
      email: 'seller@example.com',
      password: 'seller-password-123',
    }),
  ).rejects.toThrow('Mongo write failed')
  expect(sellers.size).toBe(0)
})
