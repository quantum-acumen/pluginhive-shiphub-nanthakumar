import { createHmac, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import mongoose from 'mongoose'
import request from 'supertest'
import { io as connect } from 'socket.io-client'
import { createApp } from '../../app.js'
import { connectMongo, disconnectMongo } from '../../db/mongo.js'
import { createInternalEventsApp } from '../../internalEventsApp.js'
import { Order } from '../../models/Order.js'
import { OrderStatusView } from '../../models/OrderStatusView.js'
import { Shipment } from '../../models/Shipment.js'
import { createTrackingQueue } from '../../queue/trackingQueue.js'
import { attachSocketServer, emitShipmentStatus } from '../../realtime.js'
import { orderRepository } from '../../repositories/orderRepository.js'
import { shipmentRepository } from '../../repositories/shipmentRepository.js'
import { projectShipmentUpdate } from '../../services/dashboardProjection.js'
import * as orderService from '../../services/orderService.js'
import { createShipmentService } from '../../services/shipmentService.js'
import { createTrackingProcessor } from '../../../tracking-service/processor.js'
import { createTrackingDatabase } from '../../../tracking-service/db.js'

const run = process.env.TEST_DATABASE_URL && process.env.TEST_MONGODB_URI ? test : test.skip

run('signed carrier webhook persists history and projects before notifying the authorized dashboard', async () => {
  const sellerId = randomUUID()
  const carrierWebhookSecret = 'tracking-e2e-secret'
  const internalEventSecret = 'private-tracking-e2e-secret'
  const database = createTrackingDatabase({ connectionString: process.env.TEST_DATABASE_URL })
  const sqs = []
  const queue = createTrackingQueue({
    queueUrl: 'https://sqs.example.com/test', region: 'ap-southeast-2',
    client: { async send({ input }) { sqs.push(JSON.parse(input.MessageBody)); return { MessageId: randomUUID() } } },
  })
  const authService = { authenticate: async () => ({ role: 'seller', sellerId }) }
  const shipmentService = createShipmentService({ orderService })
  const api = createServer(createApp({ orderService, authService, shipmentService, carrierWebhookSecret, enqueueCarrierEvent: queue.enqueue }))
  const socketServer = attachSocketServer(api, { authService })
  const internal = createServer(createInternalEventsApp({
    internalEventSecret, publishShipmentUpdate: (event) => emitShipmentStatus(socketServer, event),
    processCarrierEvent: async (event, carrier) => {
      const result = await shipmentService.processCarrierEvent(event, carrier)
      await projectShipmentUpdate(result.shipment.orderId)
      return result
    },
  }))
  let socket
  let order
  try {
    await connectMongo(process.env.TEST_MONGODB_URI)
    await database.initialize()
    order = await orderRepository.create({
      sellerId, customerName: 'Tracking customer', origin: 'Chennai', destination: 'Delhi',
      shipmentDate: new Date('2027-01-01'), estimatedDelivery: new Date('2027-01-03'), packageCount: 1, weightKg: 2,
    })
    const shipment = await shipmentRepository.create({
      orderId: order._id, sellerId, carrierCode: 'carrier', carrierName: 'Carrier', serviceName: 'Road',
      rateId: 'RATE-e2e', price: 12, currency: 'INR', trackingNumber: randomUUID(), labelReference: randomUUID(), status: 'LabelCreated',
    })
    await Promise.all([api, internal].map((server) => new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })))
    socket = connect(`http://127.0.0.1:${api.address().port}`, { auth: { token: 'fixture' }, transports: ['websocket'], reconnection: false })
    await once(socket, 'connect')
    const processor = createTrackingProcessor({
      database, internalSecret: internalEventSecret,
      orderServiceInternalUrl: `http://127.0.0.1:${internal.address().port}`, logger: { info() {}, error() {} },
    })
    const send = async (eventType, occurredAt, valid = true) => {
      const event = { eventId: randomUUID(), eventType, occurredAt, trackingNumber: shipment.trackingNumber }
      const body = JSON.stringify(event)
      const signature = createHmac('sha256', valid ? carrierWebhookSecret : 'wrong').update(body).digest('hex')
      await request(api).post('/api/v1/webhooks/carriers/carrier').type('json').set('X-Carrier-Signature', signature)
        .send(body).expect(valid ? 202 : 401)
      return event
    }
    const time = Date.now()
    await send('PICKED_UP', new Date(time - 3000).toISOString(), false)
    expect(sqs).toHaveLength(0)
    await send('IN_TRANSIT', new Date(time - 2000).toISOString())
    await processor.process(sqs[0])
    const notification = once(socket, 'shipment:status')
    const delivered = await send('DELIVERED', new Date(time).toISOString())
    await processor.process(sqs[1])
    expect(await notification).toEqual([expect.objectContaining({ eventId: delivered.eventId, shipmentStatus: 'Delivered' })])
    await expect(processor.process(sqs[1])).resolves.toMatchObject({ duplicate: true })
    const late = await send('PICKED_UP', new Date(time - 1000).toISOString())
    await processor.process(sqs[2])
    const current = await Shipment.findById(shipment._id).lean()
    expect(current.status).toBe('Delivered')
    expect(current.events).toHaveLength(3)
    expect(current.events).toContainEqual(expect.objectContaining({ eventId: late.eventId, historical: true }))
    const dashboard = await request(api).get('/api/v1/dashboard/orders').set('Authorization', 'Bearer fixture').expect(200)
    expect(dashboard.body.data).toContainEqual(expect.objectContaining({ id: String(order._id), orderStatus: 'Delivered', shipmentStatus: 'Delivered' }))
  } finally {
    socket?.disconnect()
    await Promise.all([
      socketServer.close(),
      internal.listening ? new Promise((resolve) => internal.close(resolve)) : undefined,
      database.pool.end(),
    ])
    if (order && mongoose.connection.readyState === 1) await Promise.all([
      Order.deleteOne({ _id: order._id }), OrderStatusView.deleteOne({ _id: order._id }), Shipment.deleteOne({ orderId: order._id }),
    ])
    await disconnectMongo()
  }
}, 25_000)
