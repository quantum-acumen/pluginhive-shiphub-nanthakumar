import { Server as SocketIOServer } from 'socket.io'

export function attachSocketServer(server, { clientOrigin, authService }) {
  const io = new SocketIOServer(server, { cors: { origin: clientOrigin, credentials: false } })
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token
      const identity = await authService.authenticate(typeof token === 'string' ? `Bearer ${token}` : '')
      socket.data.identity = identity
      next()
    } catch {
      next(new Error('unauthorized'))
    }
  })
  io.on('connection', (socket) => {
    const identity = socket.data.identity
    if (identity.userId) socket.join(`user:${identity.userId}`)
    if (identity.role === 'seller' && identity.sellerId) socket.join(`seller:${identity.sellerId}`)
    if (identity.role === 'admin') socket.join('admins')
  })
  return io
}

export function emitShipmentStatus(io, payload) {
  // Tracking Step 06B -> During the carrier callback, notify the seller and Admin rooms via Socket.IO.
  io.to(`seller:${payload.sellerId}`).emit('shipment:status', payload)
  io.to('admins').emit('shipment:status', payload)
}
