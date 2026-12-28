import { randomUUID } from 'node:crypto'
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
