import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { io as client } from 'socket.io-client'
import { setTimeout as delay } from 'node:timers/promises'
import { attachSocketServer, connectRealtimeRedis, emitBulkProgress } from '../../realtime.js'

const run = process.env.TEST_REDIS_URL ? test : test.skip

run('publishes bulk progress across API replicas and only to authorized rooms', async () => {
  const sellerId = randomUUID()
  const tokens = new Map([
    ['owner', { role: 'seller', sellerId }],
    ['other', { role: 'seller', sellerId: randomUUID() }],
    ['admin', { role: 'admin' }],
  ])
  const authService = { authenticate: async (bearer) => tokens.get(bearer.replace(/^Bearer /, '')) }
  const start = async () => {
    const server = createServer()
    const io = attachSocketServer(server, { authService })
    const redis = connectRealtimeRedis(process.env.TEST_REDIS_URL, (_type, payload) => emitBulkProgress(io, payload))
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    return { io, redis, url: `http://127.0.0.1:${server.address().port}` }
  }
  const replicas = await Promise.all([start(), start()])
  const sockets = []
  try {
    for (const [i, token] of ['owner', 'other', 'admin'].entries()) {
      const socket = client(replicas[i % replicas.length].url, { auth: { token }, transports: ['websocket'], reconnection: false })
      sockets.push(socket)
      await once(socket, 'connect')
    }
    const events = sockets.map(() => [])
    sockets.forEach((socket, index) => socket.on('bulk:progress', (event) => events[index].push(event)))
    expect(await replicas[0].redis.ready).toBe(true)
    expect(await replicas[1].redis.ready).toBe(true)
    const jobId = randomUUID()
    const owner = once(sockets[0], 'bulk:progress')
    const admin = once(sockets[2], 'bulk:progress')
    await expect(replicas[1].redis.publish('bulk', { sellerId, jobId })).resolves.toBe(true)
    await Promise.all([owner, admin])
    await delay(40)
    expect(events).toEqual([[{ jobId }], [], [{ jobId }]])
  } finally {
    sockets.forEach((socket) => socket.disconnect())
    for (const replica of replicas) replica.redis.close()
    await Promise.all(replicas.map(({ io }) => io.close()))
  }
}, 10_000)
