import express from 'express'
import helmet from 'helmet'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { errorHandler } from './middleware/errorHandler.js'
import { HttpError } from './errors.js'
import { listDashboardOrders } from './services/dashboardService.js'
import { createOrdersRouter } from './routes/orders.js'
import { createOrderController } from './controllers/orderController.js'
import { createSellersRouter } from './routes/sellers.js'
import { createProductsRouter } from './routes/products.js'
import { createAddressSearchRouter } from './routes/addressSearch.js'
import { createCarriersRouter } from './routes/carriers.js'
import { createGraphqlHandler } from './graphql/index.js'
import { createRateLimiter } from './middleware/rateLimit.js'
import { createUsersRouter } from './routes/users.js'
import { createAuthRouter } from './routes/auth.js'
import { createWebhookRouter } from './routes/webhooks.js'
import { createSellerAuth } from './middleware/sellerAuth.js'
import { createAdminAuth } from './middleware/adminAuth.js'
import { createCarrierWebhookAuth } from './middleware/carrierWebhookAuth.js'
import { loopbackAddresses, renderMetrics, recordHttpError, recordHttpRequest, observeHttpDuration } from '../observability/metrics.js'
import { randomUUID } from 'node:crypto'
import { httpTracingMiddleware } from '../observability/tracing.js'
import { logger } from './logger.js'
import { createIntegrationRouter, createPublicRouter } from './routes/integrations.js'
import { createLoginCredentials } from './services/loginCredentials.js'
import { createAuthRateLimiters } from './middleware/authRateLimit.js'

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
  baseRates,
  quoteCache,
  bulkJobs,
  integrationKeys,
  outboundWebhooks,
  shipmentService,
  trackingClient,
  searchIndex,
  authRedis,
  addressSearch,
  trustProxyHops = 0,
  loginPrivateKey,
  clientOrigin = 'http://localhost:5173',
  clientBuildDirectory = path.join(projectDirectory, 'client', 'dist'),
  userAdminApiKey = process.env.USER_ADMIN_API_KEY,
  carrierWebhookSecret,
  enqueueCarrierEvent,
  processCarrierEvent,
  enqueueTrackingEvent,
  readinessChecks = {},
}) {
  const app = express()
  app.set('trust proxy', trustProxyHops)
  const socketOrigin = new URL(clientOrigin)
  const https = socketOrigin.protocol === 'https:'
  socketOrigin.protocol = https ? 'wss:' : 'ws:'
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        connectSrc: ["'self'", socketOrigin.origin],
        ...(https ? {} : { upgradeInsecureRequests: null }),
      },
    },
    ...(https ? {} : { strictTransportSecurity: false }),
  }))
  const loginCredentials = createLoginCredentials({ privateKeyPem: loginPrivateKey, redis: authRedis })
  const authLimits = createAuthRateLimiters(authRedis)
  app.use((request, response, next) => {
    const incoming = request.get('X-Correlation-ID')
    request.correlationId = typeof incoming === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(incoming) ? incoming : randomUUID()
    response.setHeader('X-Correlation-ID', request.correlationId)
    const started = process.hrtime.bigint()
    response.once('finish', () => {
      const duration = Number(process.hrtime.bigint() - started) / 1e9
      observeHttpDuration('order-service', duration)
      logger.info('HTTP request completed', {
        correlationId: request.correlationId,
        ...(request.traceContext ?? {}),
        method: request.method,
        route: request.route?.path ?? request.path,
        statusCode: response.statusCode,
        durationMs: duration * 1000,
      })
    })
    next()
  })
  // Tracing -> Carry request context into the Order Service for correlated spans.
  app.use(httpTracingMiddleware('order-service'))
  app.use((request, response, next) => {
    response.once('finish', () => {
      if (response.statusCode >= 400) recordHttpError('order-service', request.method, response.statusCode)
      recordHttpRequest('order-service', request.method, response.statusCode)
    })
    next()
  })
  const adminAuth = createAdminAuth(authService, userAdminApiKey)
  const webhookAuth = createCarrierWebhookAuth(carrierWebhookSecret)

  app.use((request, response, next) => {
    response.setHeader('Access-Control-Allow-Origin', clientOrigin)
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    response.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Idempotency-Key, Authorization, X-Carrier-Signature, X-Correlation-ID',
    )
    response.setHeader('Vary', 'Origin')
    if (request.method === 'OPTIONS') return response.status(204).end()
    next()
  })
  const graphqlLimit = createRateLimiter({ limit: 120, windowMs: 60_000 })
  app.post('/graphql', graphqlLimit)
  app.use(
    express.json({
      limit: '1mb',
      verify: (request, _response, buffer) => {
        request.rawBody = Buffer.from(buffer)
      },
    }),
  )
  app.get('/health/live', (_request, response) => response.json({ status: 'ok', service: 'order-service', check: 'liveness' }))
  async function checkReadiness() {
    const checks = await Promise.all(Object.entries(readinessChecks).map(async ([name, check]) => {
      try { await check(); return [name, 'ok'] } catch { return [name, 'unhealthy'] }
    }))
    const dependencies = Object.fromEntries(checks)
    const ready = checks.every(([, state]) => state === 'ok')
    return { ready, dependencies }
  }
  app.get('/health/ready', async (_request, response) => {
    const { ready, dependencies } = await checkReadiness()
    response.status(ready ? 200 : 503).json({ status: ready ? 'ok' : 'unhealthy', service: 'order-service', check: 'readiness', dependencies })
  })
  app.get('/health', (_request, response) => response.json({ status: 'ok', service: 'order-service', check: 'liveness' }))
  app.get('/metrics', async (request, response) => {
    if (process.env.METRICS_LOOPBACK_ONLY === 'true' && !loopbackAddresses.has(request.socket.remoteAddress)) {
      return response.sendStatus(404)
    }
    const readiness = process.env.METRICS_LOOPBACK_ONLY === 'true' ? await checkReadiness() : undefined
    response.type('text/plain; version=0.0.4; charset=utf-8').send(renderMetrics('order-service', readiness?.ready))
  })
  app.post(
    // Order Step 05A -> Dispatch POST /graphql to the schema and resolver with authentication available in context.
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
  app.use('/api/v1/addresses', createAddressSearchRouter(authenticate, addressSearch))
  if (shipmentService?.getTrackingByNumber) {
    app.get('/api/v1/tracking', authenticate, async (request, response) => {
      response.set('Cache-Control', 'private, no-store')
      response.json(await shipmentService.getTrackingByNumber(request.query.trackingNumber, request.auth))
    })
  }
  app.get(['/search/orders', '/api/v1/search/orders'], authenticate,
    createOrderController(orderService, referenceService, userService, searchIndex).searchOrders)
  app.get(['/dashboard/orders', '/api/v1/dashboard/orders'], authenticate, async (request, response) => {
    const { role, sellerId } = request.auth
    if (role !== 'seller' || !sellerId) throw new HttpError(403, 'FORBIDDEN', 'Seller access is required.')
    response.set('Cache-Control', 'private, no-store').json(await listDashboardOrders(request.query, sellerId))
  })
  const jwtAdminAuth = createAdminAuth(authService, null)
  if (integrationKeys) {
    app.use('/api/v1/integrations', createIntegrationRouter(integrationKeys, authenticate, outboundWebhooks))
    app.use('/public/v1', createPublicRouter({ keys: integrationKeys, orderService, shipmentService, bulkJobs }))
  }
  app.get('/api/v1/features', (_request, response) => response.json({ bulkJobs: Boolean(bulkJobs), outboundWebhooks: Boolean(outboundWebhooks) }))
  app.use('/api/v1/auth', createAuthRouter(authService, loginCredentials, authLimits))
  app.use(
    '/api/v1/orders',
    createOrdersRouter({
      orderService,
      rateService,
      shipmentService,
      trackingClient,
      referenceService,
      userService,
      authenticate,
      searchIndex,
      quoteCache,
      bulkJobs,
    }),
  )
  app.use('/api/v1/webhooks', createWebhookRouter(shipmentService, webhookAuth, enqueueCarrierEvent ?? enqueueTrackingEvent, processCarrierEvent))
  app.use(
    '/api/v1/sellers',
    createSellersRouter(referenceService, adminAuth, { userService, authService, registrationLimit: authLimits.register }),
  )
  app.use('/api/v1/products', createProductsRouter(authenticate, referenceService))
  app.use('/api/v1/carriers', createCarriersRouter(referenceService, adminAuth, authenticate, jwtAdminAuth, baseRates))
  app.use('/api/v1/users', createUsersRouter(userService, adminAuth))
  app.use('/api/v1', (_request, _response, next) => {
    next(new HttpError(404, 'ENDPOINT_NOT_FOUND', 'API endpoint not found.'))
  })

  app.head('/', async (_request, response) => {
    response.set('Cache-Control', 'no-store')
    response.set('X-ShipHub-Login-Key', await loginCredentials.publicKey())
    response.status(200).end()
  })
  async function serveClient(_request, response) {
    const html = await readFile(path.join(clientBuildDirectory, 'index.html'), 'utf8')
    const key = await loginCredentials.publicKey()
    response.set('Cache-Control', 'no-store')
    response.type('html').send(html.replace('</head>', () =>
      `<meta name="shiphub-login-key" content="${key}"></head>`,
    ))
  }
  app.get(['/', '/index.html'], serveClient)
  app.use(express.static(clientBuildDirectory, { index: false }))
  app.use((request, response, next) => {
    if (request.method === 'GET' && request.accepts('html')) {
      return serveClient(request, response)
    }
    next(new HttpError(404, 'NOT_FOUND', 'Resource not found.'))
  })
  app.use(errorHandler)
  return app
}
