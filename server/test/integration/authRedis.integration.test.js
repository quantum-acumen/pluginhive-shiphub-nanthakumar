import { createPublicKey, generateKeyPairSync, publicEncrypt, randomUUID } from 'node:crypto'
import { jest } from '@jest/globals'
import { createClient } from 'redis'
import request from 'supertest'
import { createApp } from '../../app.js'

const integration = process.env.TEST_REDIS_URL ? test : test.skip

integration('two API instances share login limits through Redis', async () => {
  const first = createClient({ url: process.env.TEST_REDIS_URL })
  const second = first.duplicate()
  await Promise.all([first.connect(), second.connect()])
  try {
    const api = [first, second].map((authRedis) => request(createApp({ authService: {}, authRedis })))
    const email = `${randomUUID()}@example.test`
    const login = (index, address) => api[index].post('/api/v1/auth/login').send({ email: address })
    for (let attempt = 0; attempt < 10; attempt += 1) await login(attempt % 2, email).expect(401)
    await login(1, email).expect(429)
    await login(0, `${randomUUID()}@example.test`).expect(401)
  } finally {
    first.destroy()
    second.destroy()
  }
})

integration('a login key from one API works on another and Redis rejects cross-instance replay', async () => {
  const { privateKey: loginPrivateKey } = generateKeyPairSync('rsa', {
    modulusLength: 3072,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
  })
  const firstRedis = createClient({ url: process.env.TEST_REDIS_URL })
  const secondRedis = firstRedis.duplicate()
  await Promise.all([firstRedis.connect(), secondRedis.connect()])
  try {
    const email = `${randomUUID()}@example.test`
    const password = 'Temporary fixture password'
    const login = jest.fn(async () => ({ token: 'fixture-session' }))
    const [first, second] = [firstRedis, secondRedis].map((authRedis) =>
      request(createApp({ authService: { login }, authRedis, loginPrivateKey })))
    const { headers } = await first.head('/').expect('Cache-Control', 'no-store').expect(200)
    const encoded = headers['x-shiphub-login-key']
    await second.head('/').expect('X-ShipHub-Login-Key', encoded).expect(200)
    const key = createPublicKey({ key: Buffer.from(encoded, 'base64'), format: 'der', type: 'spki' })
    const makePayload = () => {
      const sentAt = Date.now()
      const ciphertext = publicEncrypt({
        key, oaepHash: 'sha256', oaepLabel: Buffer.from(JSON.stringify([sentAt, email])),
      }, Buffer.from(password, 'utf16le'))
      return { email, sentAt, encryptedPassword: ciphertext.toString('base64') }
    }
    const submit = (api, payload) => api.post('/api/v1/auth/login').send(payload)

    const payload = makePayload()
    await submit(second, payload).expect(200, { token: 'fixture-session' })
    await submit(first, payload).expect(401)
    expect(login).toHaveBeenCalledTimes(1)
    expect(login).toHaveBeenCalledWith({ email, password })

    const concurrent = makePayload()
    const results = await Promise.all([submit(first, concurrent), submit(second, concurrent)])
    expect(results.map(({ status }) => status).sort()).toEqual([200, 401])
    expect(login).toHaveBeenCalledTimes(2)

    firstRedis.destroy()
    await submit(first, makePayload()).expect(503)
    expect(login).toHaveBeenCalledTimes(2)
  } finally {
    if (firstRedis.isOpen) firstRedis.destroy()
    if (secondRedis.isOpen) secondRedis.destroy()
  }
})
