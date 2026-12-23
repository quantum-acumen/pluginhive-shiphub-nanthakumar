import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from './app.js'
import { createInternalEventsApp } from './internalEventsApp.js'
import { connectMongo, disconnectMongo, loadLegacyCarrierRateCards } from './db/mongo.js'
import { createPostgresPool, initializePostgres } from './db/postgres.js'
import { connectWithRetry } from './db/retry.js'
import { createReferenceRepository } from './repositories/referenceRepository.js'
import { userRepository } from './repositories/userRepository.js'
import { createReferenceService } from './services/referenceService.js'
import { createUserService } from './services/userService.js'
import { createAuthService } from './services/authService.js'
import { createCarrierClient } from './services/carrierClient.js'
import { createCarrierBaseRateService } from './services/carrierBaseRateService.js'
import { createCarrierRateCatalogRepository } from './repositories/carrierRateCatalogRepository.js'
import { migrateCarrierRateCatalog } from './db/migrations/carrierRateCatalog.js'
import { createRateService } from './services/rateService.js'
import { createRateCache } from './services/rateCache.js'
import { createShipmentService } from './services/shipmentService.js'
import * as orderService from './services/orderService.js'
import { loadConfig } from './config.js'
import { configureLogger, logger } from './logger.js'
import { createTrackingQueue } from './queue/trackingQueue.js'
import { createTrackingClient } from './services/trackingClient.js'
import { attachSocketServer, emitShipmentStatus } from './realtime.js'
import { startTracing, stopTracing } from '../observability/tracing.js'
import { startDashboardProjection } from './services/dashboardProjection.js'
import { createOrderSearchIndex } from './services/orderSearchIndex.js'
import { startOrderSearchProjection } from './services/orderSearchProjection.js'
import mongoose from 'mongoose'

export async function startServer() {
  const config = loadConfig()
  await startTracing('order-service')
  configureLogger(config.logLevel, [
    config.jwtSecret,
    config.adminPassword,
    config.userAdminApiKey,
    config.carrierMockApiKey,
    config.carrierWebhookSecret,
    config.redisUrl,
  ])
  const pool = createPostgresPool(
    config.databaseUrl,
    config.postgresConnectionTimeoutMs,
    config.postgresPoolMax,
  )
  pool.on('error', (error) => {
    logger.warn('Order PostgreSQL connection closed', {
      outcome: 'database_connection_error',
      code: error.code ?? error.name,
    })
  })
  const userService = createUserService(userRepository)
  try {
    await Promise.all([
      connectWithRetry(
        () =>
          connectMongo(
            config.mongodbUri,
            config.mongoServerSelectionTimeoutMs,
            config.runStartupMigrations,
          ),
        'MongoDB',
        {
          attempts: config.databaseConnectAttempts,
          delayMs: config.databaseRetryDelayMs,
        },
      ),
      connectWithRetry(async () => {
        await pool.query('SELECT 1')
        if (config.runStartupMigrations) await initializePostgres(pool)
      }, 'PostgreSQL', {
        attempts: config.databaseConnectAttempts,
        delayMs: config.databaseRetryDelayMs,
      }),
    ])
    if (config.runStartupMigrations) await migrateCarrierRateCatalog(pool, loadLegacyCarrierRateCards)
    if (config.adminEmail && config.adminPassword) {
      await userService.ensureAdminAccount({
        name: config.adminName,
        email: config.adminEmail,
        password: config.adminPassword,
      })
    }
  } catch (error) {
    await pool.end()
    await disconnectMongo()
    throw error
  }

  const quoteCache = createRateCache({ url: config.redisUrl })
  const referenceService = createReferenceService(createReferenceRepository(pool), { quoteCache })
  const baseRates = createCarrierBaseRateService({ referenceService, quoteCache, repository: createCarrierRateCatalogRepository(pool) })
  const carrierClient = createCarrierClient({
    baseUrl: config.carrierApiUrl,
    apiKey: config.carrierMockApiKey,
    timeoutMs: config.carrierTimeoutMs,
  })
  const authService = createAuthService({
    userService,
    referenceService,
    users: userRepository,
    secret: config.jwtSecret,
  })
  const internalEventPublisher = (payload) => emitShipmentStatus(io, payload)
  const trackingQueue = config.trackingQueueUrl
    ? createTrackingQueue({ queueUrl: config.trackingQueueUrl, region: config.awsRegion })
    : undefined
  const shipmentService = createShipmentService({
    orderService,
    carrierClient,
    publishTrackingEvent: trackingQueue?.enqueueEvent,
    listPermittedCarriers: referenceService.listPermittedCarriers,
  })
  const trackingClient = createTrackingClient({
    baseUrl: config.trackingServiceInternalUrl,
    internalSecret: config.internalEventSecret,
  })
  const searchIndex = config.openSearchUrl ? createOrderSearchIndex({ url: config.openSearchUrl }) : null
  const app = createApp({
    orderService,
    searchIndex,
    referenceService,
    userService,
    authService,
    baseRates,
    quoteCache,
    rateService: createRateService({
      orderService, carrierClient, baseRates, quoteCache, listPermittedCarriers: referenceService.listPermittedCarriers,
    }),
    shipmentService,
    trackingClient,
    clientOrigin: config.clientOrigin,
    userAdminApiKey: config.userAdminApiKey,
    carrierWebhookSecret: config.carrierWebhookSecret,
    enqueueCarrierEvent: trackingQueue?.enqueue,
    readinessChecks: {
      mongodb: async () => {
        if (mongoose.connection.readyState !== 1) throw new Error('MongoDB is unavailable.')
        await mongoose.connection.db.command({ ping: 1 }, { timeoutMS: 2_000 })
      },
      postgres: async () => { await pool.query('SELECT 1') },
      sqs: async () => { if (trackingQueue) await trackingQueue.check() },
    },
  })
  const server = createServer(app)
  const io = attachSocketServer(server, { clientOrigin: config.clientOrigin, authService })
  const internalServer = createServer(createInternalEventsApp({
    internalEventSecret: config.internalEventSecret,
    publishShipmentUpdate: internalEventPublisher,
    processCarrierEvent: (event, carrierCode) => shipmentService.processCarrierEvent(event, carrierCode),
  }))
  const listen = (target, host, port) => new Promise((resolve, reject) => {
    const onError = (error) => reject(error)
    target.once('error', onError)
    target.listen(port, host, () => {
      target.off('error', onError)
      resolve()
    })
  })
  try {
    await listen(server, config.host, config.port)
    await listen(internalServer, config.internalApiHost, config.internalApiPort)
  } catch (error) {
    await new Promise((resolve) => io.close(resolve))
    if (internalServer.listening) {
      await new Promise((resolve) => internalServer.close(resolve))
    }
    quoteCache?.close()
    await Promise.all([pool.end(), disconnectMongo()])
    await stopTracing()
    throw error
  }
  logger.info(
    `ShipHub API listening at http://${config.host}:${config.port}.`,
  )
  logger.info(
    `ShipHub internal event listener bound to ${config.internalApiHost}:${config.internalApiPort}.`,
  )

  const stopDashboardProjection = startDashboardProjection({ delayMs: config.projectionDelayMs })
  const stopSearchProjection = searchIndex
    ? startOrderSearchProjection(searchIndex, { delayMs: config.searchIndexDelayMs })
    : undefined
  const shutdown = async () => {
    await Promise.all([stopDashboardProjection(), stopSearchProjection?.()])
    await Promise.all([
      new Promise((resolve) => io.close((error) => {
        if (error) logger.error('Failed to close the public API server cleanly:', error)
        resolve()
      })),
      new Promise((resolve) => internalServer.close((error) => {
        if (error) logger.error('Failed to close the internal event listener cleanly:', error)
        resolve()
      })),
    ])
    quoteCache?.close()
    await Promise.all([pool.end(), disconnectMongo()])
    await stopTracing()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  return server
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch((error) => {
    logger.error('ShipHub failed to start:', error)
    process.exitCode = 1
  })
}
