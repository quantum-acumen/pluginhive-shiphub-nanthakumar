import express from 'express'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { errorHandler } from './middleware/errorHandler.js'
import { HttpError } from './errors.js'
import { createOrdersRouter } from './routes/orders.js'
import { createSellersRouter } from './routes/sellers.js'
import { createCarriersRouter } from './routes/carriers.js'
import { createGraphqlHandler } from './graphql/schema.js'
import { createUsersRouter } from './routes/users.js'
import { createAuthRouter } from './routes/auth.js'
import { createWebhookRouter } from './routes/webhooks.js'
import { createSellerAuth } from './middleware/sellerAuth.js'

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
}) {
  const app = express()
  const allowedOrigin = process.env.CLIENT_ORIGIN ?? 'http://localhost:5173'

  app.use((request, response, next) => {
    response.setHeader('Access-Control-Allow-Origin', allowedOrigin)
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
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
      authenticate,
    }),
  )
  app.use('/api/v1/webhooks', createWebhookRouter(shipmentService))
  app.use('/api/v1/sellers', createSellersRouter(referenceService))
  app.use('/api/v1/carriers', createCarriersRouter(referenceService))
  app.use('/api/v1/users', createUsersRouter(userService))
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
