import { createPublicKey, publicEncrypt, randomBytes, scryptSync } from 'node:crypto'
import { jest } from '@jest/globals'
import bcrypt from 'bcryptjs'
import request from 'supertest'
import { createApp } from '../../app.js'
import { createAuthService } from '../../services/authService.js'
import { createUserService } from '../../services/userService.js'
import { verifyAccessToken, verifyPasswordChangeToken, verifySellerToken } from '../../utils/jwt.js'

const sellerId = 'c0a80101-0000-4000-8000-000000000001'
const userId = '65f1a2b3c4d5e6f7890a1234'
const secret = 'a-test-jwt-secret-that-is-at-least-32-bytes-long'
const bcryptHash = bcrypt.hash.bind(bcrypt)
let hashSpy

beforeEach(() => {
  // Use real bcrypt hashes with a smaller work factor for test credentials.
  hashSpy = jest.spyOn(bcrypt, 'hash').mockImplementation((password) => bcryptHash(password, 4))
})

afterEach(() => hashSpy.mockRestore())

function createRepositories() {
  const users = new Map()
  const sellers = new Map()
  const userRepository = {
    findByEmail: async (email) =>
      [...users.values()].find((user) => user.email === email) ?? null,
    findCredentialsByEmail: async (email) =>
      [...users.values()].find((user) => user.email === email) ?? null,
    findById: async (id) => users.get(id) ?? null,
    findCredentialsById: async (id) => users.get(id) ?? null,
    findBySellerId: async (id) =>
      [...users.values()].find((user) => user.sellerId === id) ?? null,
    update: async (id, changes) => {
      const user = users.get(id)
      if (!user) return null
      Object.assign(user, changes)
      return user
    },
    updateCredentials: async (id, expected, changes) => {
      const user = users.get(id)
      if (!user?.isActive || Object.entries(expected).some(([key, value]) => user[key] !== value)) {
        return null
      }
      Object.assign(user, changes)
      return user
    },
    create: async (data) => {
      const user = {
        _id: (BigInt(`0x${userId}`) + BigInt(users.size)).toString(16),
        role: 'user',
        isActive: true,
        isEmailVerified: false,
        lastLogin: null,
        createdAt: new Date('2026-12-05T00:00:00.000Z'),
        updatedAt: new Date('2026-12-05T00:00:00.000Z'),
        ...data,
      }
      users.set(user._id, user)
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
  hashSpy.mockImplementationOnce(bcryptHash)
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
  expect(bcrypt.getRounds(users.get(userId).password)).toBe(12)
  expect(verifyPasswordChangeToken(registered.passwordChangeToken, secret)).toMatchObject({
    sub: userId,
    sellerId,
    role: 'seller',
  })

  // Simulate a seller created before password setup was required.
  delete users.get(userId).mustChangePassword
  delete users.get(userId).passwordVersion
  const legacySalt = randomBytes(16).toString('hex')
  users.get(userId).password =
    `scrypt$${legacySalt}$${scryptSync('seller-password-123', legacySalt, 64).toString('hex')}`
  const loggedIn = await authService.login({
    email: 'seller@example.com',
    password: 'seller-password-123',
  })
  expect(loggedIn.token).toBeTruthy()
  expect(verifySellerToken(loggedIn.token, secret)).toMatchObject({ sub: userId, sellerId })
  expect(await authService.authenticate(`Bearer ${loggedIn.token}`)).toEqual({
    userId, sellerId, role: 'seller',
  })
  expect(users.get(userId).password).toMatch(/^\$2[ab]\$/)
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
  expect(result.token).toBeUndefined()
  const newPassword = 'Copper rivers cross cedar hills'
  await authService.changeSellerPassword(result.passwordChangeToken, {
    password: newPassword, confirmation: newPassword,
  })
  const { token } = await authService.login({ email: 'seller@example.com', password: newPassword })

  await expect(
    authService.authenticate(`Bearer ${token.slice(0, -1)}x`),
  ).rejects.toMatchObject({ status: 401, code: 'UNAUTHORIZED' })

  users.get(userId).isActive = false
  await expect(
    authService.authenticate(`Bearer ${token}`),
  ).rejects.toMatchObject({ status: 401, code: 'UNAUTHORIZED' })
})

test('admin-created sellers can only set a password until they sign in with the replacement', async () => {
  const { users, userRepository, referenceService } = createRepositories()
  const userService = createUserService(userRepository)
  const authService = createAuthService({ userService, referenceService, users: userRepository, secret })
  const adminPassword = 'admin-password-12345'
  const adminEmail = 'admin@example.com'
  await userService.ensureAdminAccount({ name: 'Admin', email: adminEmail, password: adminPassword })
  const api = request(createApp({ authService, referenceService, userService }))
  const { headers } = await api.head('/').expect(200)
  const key = createPublicKey({
    key: Buffer.from(headers['x-shiphub-login-key'], 'base64'), format: 'der', type: 'spki',
  })
  const encrypt = (password, label) => publicEncrypt({
    key, oaepHash: 'sha256', oaepLabel: Buffer.from(JSON.stringify(label)),
  }, Buffer.from(password, 'utf16le')).toString('base64')
  const login = (email, password) => {
    const sentAt = Date.now()
    return api.post('/api/v1/auth/login').send({
      email, sentAt, encryptedPassword: encrypt(password, [sentAt, email]),
    })
  }
  const change = (token, password, confirmation = password) => api
    .post('/api/v1/auth/password/change')
    .set('Authorization', `Bearer ${token}`)
    .send({
      encryptedPassword: encrypt(password, [token, 'new-password']),
      encryptedConfirmation: encrypt(confirmation, [token, 'confirm-password']),
    })
  const currentUser = (token) => api.get('/api/v1/auth/me').set('Authorization', `Bearer ${token}`)

  const admin = await login(adminEmail, adminPassword).expect(200)
  const email = 'new-seller@example.com'
  const temporary = 'Temporary cedar bench 29'
  const replacement = 'Blue skies over the harbour'
  await api.post('/api/v1/sellers').set('Authorization', `Bearer ${admin.body.token}`)
    .send({ name: 'New Seller', email, password: temporary }).expect(201)

  const firstLogin = await login(email, temporary).expect(200)
  const token = firstLogin.body.passwordChangeToken
  expect(firstLogin.body.token).toBeUndefined()
  await currentUser(token).expect(401)
  await api.get('/api/v1/orders').set('Authorization', `Bearer ${token}`).expect(401)
  await change(admin.body.token, replacement).expect(401)
  await change(token, 'short').expect(400)
  await change(token, replacement, 'Different password phrase').expect(400)
  await change(token, temporary).expect(400)

  const concurrent = await Promise.all([change(token, replacement), change(token, replacement)])
  expect(concurrent.map(({ status }) => status).sort()).toEqual([204, 401])
  expect([...users.values()].find((user) => user.email === email)).toMatchObject({
    password: /^\$2[ab]\$/,
    mustChangePassword: false,
  })
  await login(email, temporary).expect(401)
  await change(token, 'A third secure passphrase').expect(401)

  // The login and password-change requests have exhausted the shared window.
  const throttled = await login(email, replacement).expect('Retry-After', /^\d+$/).expect(429)
  const retryAt = Date.now() + Number(throttled.headers['retry-after']) * 1000
  const clock = jest.spyOn(Date, 'now').mockReturnValue(retryAt)
  try {
    const nextLogin = await login(email, replacement).expect(200)
    expect(nextLogin.body.passwordChangeToken).toBeUndefined()
    await currentUser(nextLogin.body.token).expect(200)

    const nextTemporary = 'New temporary oak bench 17'
    await userService.updateSellerAccount(sellerId, { password: nextTemporary })
    await currentUser(nextLogin.body.token).expect(401)
    const resetLogin = await login(email, nextTemporary).expect(200)
    await change(resetLogin.body.passwordChangeToken, replacement).expect(204)
    await currentUser(nextLogin.body.token).expect(401)
    await currentUser(admin.body.token).expect(200)
  } finally {
    clock.mockRestore()
  }
}, 15_000)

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

test('bootstraps and authenticates an Admin account with a role-specific JWT', async () => {
  const { users, userRepository, referenceService } = createRepositories()
  const userService = createUserService(userRepository)
  const authService = createAuthService({
    userService,
    referenceService,
    users: userRepository,
    secret,
  })

  const admin = await userService.ensureAdminAccount({
    name: 'ShipHub Admin',
    email: 'ADMIN@example.com',
    password: 'admin-password-12345',
  })
  expect(admin).toMatchObject({
    email: 'admin@example.com',
    role: 'admin',
    sellerId: null,
    isActive: true,
  })
  expect(users.get(userId).password).toMatch(/^\$2[ab]\$/)

  const login = await authService.login({
    email: 'admin@example.com',
    password: 'admin-password-12345',
  })
  expect(login.user.role).toBe('admin')
  expect(login.user.sellerId).toBeNull()
  expect(verifyAccessToken(login.token, secret)).toMatchObject({
    sub: userId,
    role: 'admin',
  })
  expect(await authService.authenticate(`Bearer ${login.token}`)).toEqual({
    userId,
    sellerId: null,
    role: 'admin',
  })
})

test('HTTP login accepts encrypted credentials once and rejects invalid submissions', async () => {
  const { userRepository, referenceService } = createRepositories()
  const userService = createUserService(userRepository)
  const authService = createAuthService({
    userService, referenceService, users: userRepository, secret,
  })
  const email = 'admin@example.com'
  const password = ' 密碼🚢'.repeat(25) + 'a\u0000 '
  await userService.ensureAdminAccount({ name: 'Admin', email, password })

  const api = request(createApp({ authService }))
  const loginPath = '/api/v1/auth/login'
  const submit = (payload) => api.post(loginPath).send(payload)
  const { headers } = await api.head('/').expect('Cache-Control', 'no-store').expect(200)
  const key = createPublicKey({
    key: Buffer.from(headers['x-shiphub-login-key'], 'base64'),
    format: 'der',
    type: 'spki',
  })
  const encrypt = (value = password, sentAt = Date.now()) => {
    const encryptedPassword = publicEncrypt({
      key,
      oaepHash: 'sha256',
      oaepLabel: Buffer.from(JSON.stringify([sentAt, email])),
    }, Buffer.from(value, 'utf16le')).toString('base64')
    return { email, sentAt, encryptedPassword }
  }

  await api.post(`${loginPath}/challenge`).expect(404)
  await submit({ email, password }).expect(401)
  await submit({ ...encrypt(), password }).expect(401)
  await submit({ ...encrypt(), encryptedPassword: 'invalid' }).expect(401)
  await submit(encrypt('wrong-password')).expect(401)
  await submit({ ...encrypt(), email: 'another@example.com' }).expect(401)
  await submit(encrypt(password, Date.now() - 120_000)).expect(401)
  await submit(encrypt(password, Date.now() + 60_000)).expect(401)
  await submit({ ...encrypt(), sentAt: Date.now() - 1000 }).expect(401)

  const payload = encrypt()
  const responses = await Promise.all([submit(payload), submit(payload)])
  expect(responses.map(({ status }) => status).sort()).toEqual([200, 401])
  const success = responses.find(({ status }) => status === 200)
  expect(success.headers['cache-control']).toBe('no-store')
  expect(success.body.user).toMatchObject({ email, role: 'admin' })
  expect(success.body.user.password).toBeUndefined()
  await api.get('/api/v1/auth/me').set('Authorization', `Bearer ${success.body.token}`).expect(200)

  const throttledLogin = await submit(encrypt()).expect('Retry-After', /^\d+$/).expect(429)
  expect(throttledLogin.body.error.code).toBe('RATE_LIMITED')

  const changePath = '/api/v1/auth/password/change'
  const throttledChange = await api.post(changePath).expect('Retry-After', /^\d+$/).expect(429)
  expect(throttledChange.body.error.code).toBe('RATE_LIMITED')
})
