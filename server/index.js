import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from './app.js'
import { connectMongo, disconnectMongo } from './db/mongo.js'
import { createPostgresPool, initializePostgres } from './db/postgres.js'
import { connectWithRetry } from './db/retry.js'
import { createReferenceRepository } from './repositories/referenceRepository.js'
import { userRepository } from './repositories/userRepository.js'
import { createReferenceService } from './services/referenceService.js'
import { createUserService } from './services/userService.js'
import { createAuthService } from './services/authService.js'
import { createCarrierClient } from './services/carrierClient.js'
import { createRateService } from './services/rateService.js'
import { createShipmentService } from './services/shipmentService.js'
import * as orderService from './services/orderService.js'
import { loadConfig } from './config.js'
import { configureLogger, logger } from './logger.js'
import { createTrackingQueue } from './queue/trackingQueue.js'
import { attachSocketServer, emitShipmentStatus } from './realtime.js'

export async function startServer() {
  const config = loadConfig()
  configureLogger(config.logLevel, [
    config.jwtSecret,
    config.adminPassword,
    config.userAdminApiKey,
    config.carrierMockApiKey,
    config.carrierWebhookSecret,
  ])
  const pool = createPostgresPool(
    config.databaseUrl,
    config.postgresConnectionTimeoutMs,
    config.postgresPoolMax,
  )
  const userService = createUserService(userRepository)
  try {
    await Promise.all([
      connectWithRetry(
        () =>
          connectMongo(
            config.mongodbUri,
            config.mongoServerSelectionTimeoutMs,
          ),
        'MongoDB',
        {
          attempts: config.databaseConnectAttempts,
          delayMs: config.databaseRetryDelayMs,
        },
      ),
      connectWithRetry(async () => {
        await pool.query('SELECT 1')
        await initializePostgres(pool)
      }, 'PostgreSQL', {
        attempts: config.databaseConnectAttempts,
        delayMs: config.databaseRetryDelayMs,
      }),
    ])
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

  const referenceService = createReferenceService(
    createReferenceRepository(pool),
  )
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
  const app = createApp({
    orderService,
    referenceService,
    userService,
    authService,
    rateService: createRateService({ orderService, carrierClient }),
    shipmentService: createShipmentService({ orderService, carrierClient }),
    clientOrigin: config.clientOrigin,
    userAdminApiKey: config.userAdminApiKey,
    carrierWebhookSecret: config.carrierWebhookSecret,
    enqueueCarrierEvent: config.trackingQueueUrl
      ? createTrackingQueue({ queueUrl: config.trackingQueueUrl, region: config.awsRegion }).enqueue
      : undefined,
    internalEventSecret: config.internalEventSecret,
    publishShipmentUpdate: (payload) => emitShipmentStatus(io, payload),
  })
  const server = createServer(app)
  const io = attachSocketServer(server, { clientOrigin: config.clientOrigin, authService })
  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error)
      server.once('error', onError)
      server.listen(config.port, config.host, () => {
        server.off('error', onError)
        resolve()
      })
    })
  } catch (error) {
    await Promise.all([pool.end(), disconnectMongo()])
    throw error
  }
  logger.info(
    `ShipHub API listening at http://${config.host}:${config.port}.`,
  )

  const shutdown = async () => {
    await new Promise((resolve) => io.close(resolve))
    await Promise.all([pool.end(), disconnectMongo()])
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
