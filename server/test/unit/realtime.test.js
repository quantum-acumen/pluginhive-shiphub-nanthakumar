import { createServer } from 'node:http'
import { io as connectSocket } from 'socket.io-client'
import { attachSocketServer, emitShipmentStatus } from '../../realtime.js'

function once(socket, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}.`)), 3000)
    socket.once(event, (value) => { clearTimeout(timer); resolve(value) })
  })
}

test('rejects invalid JWTs and isolates live status events to the owning seller', async () => {
  const server = createServer()
  const identities = new Map([
    ['seller-one-token', { role: 'seller', sellerId: 'seller-one' }],
    ['seller-two-token', { role: 'seller', sellerId: 'seller-two' }],
    ['admin-token', { role: 'admin' }],
  ])
  const authService = {
    async authenticate(header) {
      const identity = identities.get(header.replace(/^Bearer /, ''))
      if (!identity) throw new Error('unauthorized')
      return identity
    },
  }
  const ioServer = attachSocketServer(server, { clientOrigin: 'http://localhost', authService })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const baseUrl = `http://127.0.0.1:${address.port}`
  const sellerOne = connectSocket(baseUrl, { auth: { token: 'seller-one-token' }, transports: ['websocket'] })
  const sellerTwo = connectSocket(baseUrl, { auth: { token: 'seller-two-token' }, transports: ['websocket'] })
  const admin = connectSocket(baseUrl, { auth: { token: 'admin-token' }, transports: ['websocket'] })
  const invalid = connectSocket(baseUrl, { auth: { token: 'invalid-token' }, transports: ['websocket'], reconnection: false })
  const invalidError = once(invalid, 'connect_error')
  const oneUpdates = []
  const twoUpdates = []
  const adminUpdates = []
  admin.on('shipment:status', (event) => adminUpdates.push(event))
  sellerOne.on('shipment:status', (event) => oneUpdates.push(event))
  sellerTwo.on('shipment:status', (event) => twoUpdates.push(event))
  try {
    await Promise.all([once(sellerOne, 'connect'), once(sellerTwo, 'connect'), once(admin, 'connect')])
    await invalidError
    const payload = { sellerId: 'seller-one', orderId: 'order-1', orderStatus: 'In Transit', shipmentStatus: 'PickedUp', eventId: 'event-1', occurredAt: new Date().toISOString() }
    const firstEvent = Promise.all([once(sellerOne, 'shipment:status'), once(admin, 'shipment:status')])
    emitShipmentStatus(ioServer, payload)
    emitShipmentStatus(ioServer, payload)
    await firstEvent
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(oneUpdates).toEqual([payload])
    expect(twoUpdates).toEqual([])
    expect(adminUpdates).toEqual([payload])

    sellerOne.disconnect()
    const reconnected = once(sellerOne, 'connect')
    sellerOne.connect()
    await reconnected
    const nextEvent = once(sellerOne, 'shipment:status')
    emitShipmentStatus(ioServer, { ...payload, eventId: 'event-2' })
    expect(await nextEvent).toMatchObject({ eventId: 'event-2' })
    expect(oneUpdates).toHaveLength(2)
  } finally {
    sellerOne.disconnect()
    sellerTwo.disconnect()
    invalid.disconnect()
    admin.disconnect()
    await new Promise((resolve) => ioServer.close(resolve))
  }
})

test('disconnects expired and revoked socket identities', async () => {
  const server = createServer()
  let active = true
  const authService = {
    async authenticate(header) {
      if (header === 'Bearer revoked' && !active) throw new Error('unauthorized')
      return {
        userId: header, role: 'seller', sellerId: 'seller-one',
        ...(header === 'Bearer expires' ? { expiresAt: Date.now() + 300 } : {}),
      }
    },
  }
  const ioServer = attachSocketServer(server, { authService, recheckMs: 20 })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  const expiring = connectSocket(url, { auth: { token: 'expires' }, transports: ['websocket'], reconnection: false })
  const revoked = connectSocket(url, { auth: { token: 'revoked' }, transports: ['websocket'], reconnection: false })
  try {
    await Promise.all([once(expiring, 'connect'), once(revoked, 'connect')])
    const disconnected = Promise.all([once(expiring, 'disconnect'), once(revoked, 'disconnect')])
    active = false
    expect(await disconnected).toEqual(['io server disconnect', 'io server disconnect'])
  } finally {
    expiring.disconnect()
    revoked.disconnect()
    await new Promise((resolve) => ioServer.close(resolve))
  }
})
