import { createClient } from 'redis'
import { logger } from './logger.js'
import { Server as SocketIOServer } from 'socket.io'

export function attachSocketServer(server, { clientOrigin, authService, recheckMs = 30_000 }) {
  const io = new SocketIOServer(server, { cors: { origin: clientOrigin, credentials: true } })
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token
      const identity = await authService.authenticate(typeof token === 'string' ? `Bearer ${token}` : '', { includeExpiry: true })
      socket.data.identity = identity
      next()
    } catch {
      next(new Error('unauthorized'))
    }
  })
  io.on('connection', (socket) => {
    const identity = socket.data.identity
    const disconnect = () => socket.disconnect(true)
    const expiresIn = (identity.expiresAt ?? Infinity) - Date.now()
    if (expiresIn <= 0) return disconnect()
    const expiry = Number.isFinite(expiresIn) ? setTimeout(disconnect, expiresIn) : undefined
    const authorization = `Bearer ${socket.handshake.auth.token}`
    let stopped = false
    let recheck
    const verify = async () => {
      try {
        const current = await authService.authenticate(authorization)
        if (current.userId !== identity.userId || current.role !== identity.role || current.sellerId !== identity.sellerId) {
          return disconnect()
        }
        if (!stopped) recheck = setTimeout(verify, recheckMs)
      } catch {
        disconnect()
      }
    }
    recheck = setTimeout(verify, recheckMs)
    socket.once('disconnect', () => {
      stopped = true
      clearTimeout(expiry)
      clearTimeout(recheck)
    })
    if (identity.role === 'seller' && identity.sellerId) socket.join(`seller:${identity.sellerId}`)
    if (identity.role === 'admin') socket.join('admins')
  })
  return io
}

const deliveredEvents = new WeakMap()

export function emitShipmentStatus(io, payload) {
  // A local notification can arrive again through Redis or a retried webhook.
  if (!deliveredEvents.has(io)) deliveredEvents.set(io, new Map())
  const recent = deliveredEvents.get(io)
  if (payload.eventId) {
    const key = JSON.stringify([payload.sellerId, payload.orderId, payload.eventId])
    const now = Date.now()
    for (const [id, expires] of recent) {
      if (expires > now) break
      recent.delete(id)
    }
    if (recent.has(key)) return
    if (recent.size >= 10_000) recent.delete(recent.keys().next().value)
    recent.set(key, now + 5 * 60 * 1000)
  }
  io.to(`seller:${payload.sellerId}`).to('admins').emit('shipment:status', payload)
}

const roomChannel = 'shiphub:realtime:v1'

export function emitBulkProgress(io, payload) {
  io.to(`seller:${payload.sellerId}`).to('admins').emit('bulk:progress', { jobId: payload.jobId })
}

export function connectRealtimeRedis(url, receive) {
  if (!url) return undefined
  const options = { url, disableOfflineQueue: true, socket: { connectTimeout: 1000 } }
  const writer = createClient(options)
  const reader = receive ? writer.duplicate() : undefined
  const connections = [writer, reader].filter(Boolean).map((client) => {
    client.on('error', (error) => logger.warn('Redis realtime connection error', { code: error.code ?? error.name }))
    return client.connect().then(async () => {
      if (client !== reader) return
      await reader.subscribe(roomChannel, (message) => {
        try {
          const { type, payload } = JSON.parse(message)
          if (['shipment', 'bulk'].includes(type) && typeof payload?.sellerId === 'string' && payload.sellerId) receive(type, payload)
        } catch {
          logger.warn('Invalid Redis realtime message')
        }
      })
    }).catch((error) => {
      logger.warn('Redis realtime connection could not start', { code: error.code ?? error.name })
      return false
    })
  })
  return {
    ready: Promise.all(connections).then((results) => results.every((result) => result !== false)),
    async publish(type, payload) {
      if (!writer.isReady) return false
      try {
        await writer.withCommandOptions({ abortSignal: AbortSignal.timeout(500) }).publish(roomChannel, JSON.stringify({ type, payload }))
        return true
      } catch {
        return false
      }
    },
    close() {
      for (const client of [writer, reader].filter(Boolean)) {
        if (client.isOpen) client.destroy()
      }
    },
  }
}
