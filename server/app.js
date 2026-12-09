import express from 'express'
import { timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { errorHandler } from './middleware/errorHandler.js'
import { HttpError } from './errors.js'
import { createOrdersRouter } from './routes/orders.js'
import { createSellersRouter } from './routes/sellers.js'
import { createCarriersRouter } from './routes/carriers.js'
import { createGraphqlHandler } from './graphql/index.js'
import { createUsersRouter } from './routes/users.js'
import { createAuthRouter } from './routes/auth.js'
import { createWebhookRouter } from './routes/webhooks.js'
import { createSellerAuth } from './middleware/sellerAuth.js'
import { createAdminAuth } from './middleware/adminAuth.js'
import { createCarrierWebhookAuth } from './middleware/carrierWebhookAuth.js'

const projectDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
)

export function createApp({
  orderService,
  referenceService,
  userService,
  authService,
  rateService,
  shipmentService,
  clientOrigin = 'http://localhost:5173',
  userAdminApiKey = process.env.USER_ADMIN_API_KEY,
  carrierWebhookSecret,
  enqueueCarrierEvent,
  internalEventSecret,
  publishShipmentUpdate = () => {},
}) {
  const app = express()
  const adminAuth = createAdminAuth(authService, userAdminApiKey)
  const webhookAuth = createCarrierWebhookAuth(carrierWebhookSecret)

  app.use((request, response, next) => {
    response.setHeader('Access-Control-Allow-Origin', clientOrigin)
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    response.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Idempotency-Key, Authorization, X-Carrier-Signature',
    )
    response.setHeader('Vary', 'Origin')
    if (request.method === 'OPTIONS') return response.status(204).end()
    next()
  })
  app.use(
    express.json({
      limit: '1mb',
      verify: (request, _response, buffer) => {
        request.rawBody = Buffer.from(buffer)
      },
    }),
  )
  app.get('/health', (_request, response) => response.json({ status: 'ok' }))
  app.post(
    '/graphql',
    createGraphqlHandler({
      orderService,
      referenceService,
      userService,
      authService,
      userAdminApiKey,
    }),
  )

  const authenticate = createSellerAuth(authService)
  app.use('/api/v1/auth', createAuthRouter(authService))
  app.use(
    '/api/v1/orders',
    createOrdersRouter({
      orderService,
      rateService,
      shipmentService,
      referenceService,
      userService,
      authenticate,
    }),
  )
  if (internalEventSecret) {
    app.post('/internal/events/shipment-status', express.json(), (request, response) => {
      const supplied = Buffer.from(request.get('X-ShipHub-Internal-Event') ?? '')
      const expected = Buffer.from(internalEventSecret)
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        response.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized.' } })
        return
      }
      const { sellerId, orderId, orderStatus, shipmentStatus, eventId, occurredAt } = request.body ?? {}
      if (![sellerId, orderId, orderStatus, shipmentStatus, eventId].every((value) => typeof value === 'string')) {
        response.status(400).json({ error: { code: 'INVALID_EVENT', message: 'Invalid shipment update.' } })
        return
      }
      publishShipmentUpdate({ sellerId, orderId, orderStatus, shipmentStatus, eventId, occurredAt })
      response.status(202).end()
    })
  }
  app.use('/api/v1/webhooks', createWebhookRouter(shipmentService, webhookAuth, enqueueCarrierEvent))
  app.use(
    '/api/v1/sellers',
    createSellersRouter(referenceService, adminAuth, { userService, authService }),
  )
  app.use('/api/v1/carriers', createCarriersRouter(referenceService, adminAuth))
  app.use('/api/v1/users', createUsersRouter(userService, adminAuth))
  app.use('/api/v1', (_request, _response, next) => {
    next(new HttpError(404, 'ENDPOINT_NOT_FOUND', 'API endpoint not found.'))
  })

  const clientBuildDirectory = path.join(projectDirectory, 'client', 'dist')
  app.use(express.static(clientBuildDirectory))
  app.use((request, response, next) => {
    if (request.method === 'GET' && request.accepts('html')) {
      response.sendFile(path.join(clientBuildDirectory, 'index.html'), (error) => {
        if (error) next(error)
      })
      return
    }
    next(new HttpError(404, 'NOT_FOUND', 'Resource not found.'))
  })
  app.use(errorHandler)
  return app
}
