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
  const invalid = connectSocket(baseUrl, { auth: { token: 'invalid-token' }, transports: ['websocket'], reconnection: false })
  const invalidError = once(invalid, 'connect_error')
  const oneUpdates = []
  const twoUpdates = []
  sellerOne.on('shipment:status', (event) => oneUpdates.push(event))
  sellerTwo.on('shipment:status', (event) => twoUpdates.push(event))
  try {
    await Promise.all([once(sellerOne, 'connect'), once(sellerTwo, 'connect')])
    await invalidError
    const payload = { sellerId: 'seller-one', orderId: 'order-1', orderStatus: 'In Transit', shipmentStatus: 'PickedUp', eventId: 'event-1', occurredAt: new Date().toISOString() }
    emitShipmentStatus(ioServer, payload)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(oneUpdates).toEqual([payload])
    expect(twoUpdates).toEqual([])
  } finally {
    sellerOne.disconnect()
    sellerTwo.disconnect()
    invalid.disconnect()
    await new Promise((resolve) => ioServer.close(resolve))
  }
})
