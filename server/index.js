import { createCarrierEventProcessor } from './services/carrierTracking.js'
import { createServer } from 'node:http'
import { S3Client } from '@aws-sdk/client-s3'
import { SQSClient } from '@aws-sdk/client-sqs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from './app.js'
import { createInternalEventsApp } from './internalEventsApp.js'
import { connectMongo, disconnectMongo, loadLegacyCarrierRateCards } from './db/mongo.js'
import { createPostgresPool, initializePostgres } from './db/postgres.js'
import { importIndiaLocations } from './db/indiaLocationImport.js'
import { connectWithRetry } from './db/retry.js'
import { createReferenceRepository } from './repositories/referenceRepository.js'
import { userRepository } from './repositories/userRepository.js'
import { createReferenceService } from './services/referenceService.js'
import { createUserService } from './services/userService.js'
import { createAuthService } from './services/authService.js'
import { connectAuthRedis } from './services/authRedis.js'
import { createCarrierClient } from './services/carrierClient.js'
import { createCarrierBaseRateService } from './services/carrierBaseRateService.js'
import { createCarrierRateCatalogRepository } from './repositories/carrierRateCatalogRepository.js'
import { migrateCarrierRateCatalog } from './db/migrations/carrierRateCatalog.js'
import { createRateService } from './services/rateService.js'
import { createRateCache } from './services/rateCache.js'
import { createShipmentService } from './services/shipmentService.js'
import { startShipmentDocumentOutbox } from './services/shipmentDocumentOutbox.js'
import * as orderOperations from './services/orderService.js'
import { createLocationRepository } from './repositories/locationRepository.js'
import { createLocationService } from './services/locations.js'
import { loadConfig } from './config.js'
import { configureLogger, logger } from './logger.js'
import { createOutboundWebhooks } from './services/outboundWebhooks.js'
import { createIntegrationKeys } from './services/integrationKeys.js'
import { startWorkerMetrics } from './workerMetrics.js'
import { createBulkJobs } from './services/bulkJobs.js'
import { startBulkQueues } from './queue/bulkQueue.js'
import { createTrackingQueue } from './queue/trackingQueue.js'
import { createTrackingClient } from './services/trackingClient.js'
import { attachSocketServer, connectRealtimeRedis, emitBulkProgress, emitShipmentStatus } from './realtime.js'
import { startTracing, stopTracing } from '../observability/tracing.js'
import { projectShipmentUpdate, startDashboardProjection } from './services/dashboardProjection.js'
import { createOrderSearchIndex } from './services/orderSearchIndex.js'
import { startOrderSearchProjection } from './services/orderSearchProjection.js'
import mongoose from 'mongoose'

export async function startServer() {
  const bulkArg = process.argv.find((arg) => arg === '--bulk-worker' || arg.startsWith('--bulk-worker='))
  const bulkWorker = Boolean(bulkArg)
  const queueKind = bulkArg?.split('=')[1]
  if (queueKind !== undefined && !['import', 'labels'].includes(queueKind)) throw new Error('Unknown bulk worker queue.')
  const webhookWorker = process.argv.includes('--webhook-worker')
  const workerOnly = bulkWorker || webhookWorker
  const config = loadConfig(process.env, { worker: workerOnly, bulkWorker })
  const outboundWebhooks = process.env.OUTBOUND_WEBHOOK_KEY ? createOutboundWebhooks(process.env.OUTBOUND_WEBHOOK_KEY) : undefined
  if (webhookWorker && !outboundWebhooks) throw new Error('OUTBOUND_WEBHOOK_KEY is required for the webhook worker.')
  const localEndpoint = process.env.BULK_LOCALSTACK_URL?.trim()
  let localBulk
  if (localEndpoint) {
    const endpoint = new URL(localEndpoint)
    if (config.nodeEnv !== 'development' || endpoint.protocol !== 'http:' ||
        endpoint.hostname !== '127.0.0.1' || endpoint.href !== endpoint.origin + '/') {
      throw new Error('BULK_LOCALSTACK_URL requires an HTTP loopback origin in development.')
    }
    // Restrict LocalStack credentials and the endpoint to the bulk clients.
    localBulk = { endpoint: endpoint.origin, region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' } }
  }
  const queuePrefix = localBulk && localBulk.endpoint + '/queue/us-east-1/000000000000/shiphub-local-bulk-'
  const urls = {
    import: process.env.BULK_ORDER_QUEUE_URL?.trim() || (queuePrefix ? queuePrefix + 'orders' : undefined),
    labels: process.env.BULK_LABEL_QUEUE_URL?.trim() || (queuePrefix ? queuePrefix + 'labels' : undefined),
  }
  const bulkBucket = process.env.BULK_UPLOAD_BUCKET?.trim() || (localBulk ? 'shiphub-local-bulk-uploads' : undefined)
  const bulkRegion = localBulk?.region ?? config.awsRegion
  const bulkEnabled = Boolean(bulkBucket && urls.import && urls.labels && bulkRegion)
  if ((bulkWorker || bulkBucket || urls.import || urls.labels) && !bulkEnabled) {
    throw new Error('Configure BULK_UPLOAD_BUCKET, both bulk queue URLs and AWS_REGION together.')
  }
  if (bulkEnabled && (urls.import === urls.labels || Object.values(urls).some((value) => {
    if (!URL.canParse(value) || value === config.trackingQueueUrl || value === config.trackingDlqUrl) return true
    const url = new URL(value)
    return localBulk ? url.origin !== localBulk.endpoint : url.protocol !== 'https:'
  }))) {
    throw new Error(localBulk
      ? 'Use two distinct bulk SQS URLs on the configured LocalStack endpoint.'
      : 'Use two distinct HTTPS bulk SQS URLs separate from tracking.')
  }
  await startTracing(bulkWorker ? 'bulk-worker' : webhookWorker ? 'webhook-worker' : 'order-service')
  configureLogger(config.logLevel, [
    config.jwtSecret,
    config.adminPassword,
    config.userAdminApiKey,
    config.carrierMockApiKey,
    config.carrierWebhookSecret,
    config.redisUrl,
    config.loginPrivateKey,
    process.env.OUTBOUND_WEBHOOK_KEY,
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
        if (config.runStartupMigrations) {
          await initializePostgres(pool)
          await importIndiaLocations(pool, undefined, { preserveCustom: true })
        }
      }, 'PostgreSQL', {
        attempts: config.databaseConnectAttempts,
        delayMs: config.databaseRetryDelayMs,
      }),
    ])
    if (config.runStartupMigrations) await migrateCarrierRateCatalog(pool, loadLegacyCarrierRateCards)
    if (!workerOnly && config.adminEmail && config.adminPassword) {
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
  const authRedis = workerOnly ? undefined : connectAuthRedis(config.redisUrl)
  const locations = createLocationService(createLocationRepository(pool), { redis: authRedis })
  const orderService = {
    ...orderOperations,
    createOrder: (input, key, repository, sellerId, metadata) =>
      orderOperations.createOrder(input, key, repository, sellerId, metadata, locations),
    updateOrder: (id, input, repository, sellerId) => orderOperations.updateOrder(id, input, repository, sellerId, locations),
  }
  const referenceService = createReferenceService(createReferenceRepository(pool), { quoteCache })
  const baseRates = createCarrierBaseRateService({ referenceService, quoteCache, repository: createCarrierRateCatalogRepository(pool) })
  const carrierClient = createCarrierClient({
    baseUrl: config.carrierApiUrl,
    apiKey: config.carrierMockApiKey,
    timeoutMs: config.carrierTimeoutMs,
  })
  const authService = workerOnly ? undefined : createAuthService({
    userService,
    referenceService,
    users: userRepository,
    secret: config.jwtSecret,
  })
  const internalEventPublisher = async (payload) => {
    emitShipmentStatus(io, payload)
    await realtime?.publish('shipment', payload)
  }
  const trackingQueue = config.trackingQueueUrl
    ? createTrackingQueue({ queueUrl: config.trackingQueueUrl, region: config.awsRegion })
    : undefined
  const rateService = createRateService({
    orderService, carrierClient, baseRates, quoteCache, locations, listPermittedCarriers: referenceService.listPermittedCarriers,
  })
  const shipmentService = createShipmentService({
    orderService,
    carrierClient,
    publishTrackingEvent: trackingQueue?.enqueueEvent,
    validateSelectedRate: rateService.validateForLabel,
    listPermittedCarriers: referenceService.listPermittedCarriers,
  })
  const processCarrierEvent = createCarrierEventProcessor({
    applyCarrierEvent: shipmentService.processCarrierEvent,
    projectShipmentUpdate,
    publishShipmentUpdate: internalEventPublisher,
  })
  const workerRealtime = workerOnly ? connectRealtimeRedis(config.redisUrl) : undefined
  const bulkJobs = bulkEnabled ? createBulkJobs({
    bucket: bulkBucket, region: bulkRegion, orderService, shipmentService, rateService, referenceService, userService,
    ...(localBulk ? { s3: new S3Client({ ...localBulk, forcePathStyle: true }) } : {}),
    notify: (payload) => localBulk && !workerOnly ? emitBulkProgress(io, payload) : workerRealtime?.publish('bulk', payload),
  }) : undefined
  const startBulkWorker = (workerUrls) => startBulkQueues({
    urls: workerUrls, region: bulkRegion, processJob: bulkJobs.process,
    ...(localBulk ? { client: new SQSClient(localBulk) } : {}),
  })
  if (workerOnly) {
    let metrics
    try {
      metrics = await startWorkerMetrics({ service: bulkWorker ? 'bulk-worker' : 'webhook-worker' })
    } catch (error) {
      workerRealtime?.close()
      quoteCache?.close()
      await Promise.all([pool.end(), disconnectMongo()])
      await stopTracing()
      throw error
    }
    const stopBulk = bulkWorker ? startBulkWorker(queueKind ? { [queueKind]: urls[queueKind] } : urls) : undefined
    const stopWebhooks = webhookWorker ? outboundWebhooks.start() : undefined
    const shutdown = async () => {
      await Promise.all([stopBulk?.(), stopWebhooks?.(), metrics?.()])
      workerRealtime?.close()
      quoteCache?.close()
      await Promise.all([pool.end(), disconnectMongo()])
      await stopTracing()
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
    return
  }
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
    authRedis,
    locations,
    trustProxyHops: config.trustProxyHops,
    loginPrivateKey: config.loginPrivateKey,
    baseRates,
    quoteCache,
    rateService,
    bulkJobs,
    integrationKeys: createIntegrationKeys({ referenceService, userService }),
    outboundWebhooks,
    shipmentService,
    trackingClient,
    clientOrigin: config.clientOrigin,
    userAdminApiKey: config.userAdminApiKey,
    carrierWebhookSecret: config.carrierWebhookSecret,
    enqueueCarrierEvent: trackingQueue?.enqueue,
    processCarrierEvent,
    readinessChecks: {
      mongodb: async () => {
        if (mongoose.connection.readyState !== 1) throw new Error('MongoDB is unavailable.')
        await mongoose.connection.db.command({ ping: 1 }, { timeoutMS: 2_000 })
      },
      postgres: async () => { await pool.query('SELECT 1') },
      sqs: async () => { if (trackingQueue) await trackingQueue.check() },
      ...(config.hostedAuth ? { redis: async () => {
        if (!authRedis?.isReady) throw new Error('Redis is unavailable.')
        await authRedis.withCommandOptions({ abortSignal: AbortSignal.timeout(500) }).ping()
      } } : {}),
    },
  })
  const server = createServer(app)
  const io = attachSocketServer(server, { clientOrigin: config.clientOrigin, authService })
  const realtime = connectRealtimeRedis(config.redisUrl, (type, payload) => {
    if (type === 'shipment') emitShipmentStatus(io, payload)
    else emitBulkProgress(io, payload)
  })
  const internalServer = createServer(createInternalEventsApp({
    internalEventSecret: config.internalEventSecret,
    publishShipmentUpdate: internalEventPublisher,
    processCarrierEvent: shipmentService.processCarrierEvent,
    projectShipmentUpdate,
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
    realtime?.close()
    quoteCache?.close()
    if (authRedis?.isOpen) authRedis.destroy()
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

  const stopLocalBulk = localBulk ? startBulkWorker(urls) : undefined
  const stopDashboardProjection = startDashboardProjection({ delayMs: config.projectionDelayMs })
  const stopDocumentOutbox = trackingQueue ? startShipmentDocumentOutbox(trackingQueue.enqueueEvent) : undefined
  const stopSearchProjection = searchIndex
    ? startOrderSearchProjection(searchIndex, { delayMs: config.searchIndexDelayMs })
    : undefined
  const shutdown = async () => {
    await Promise.all([stopDashboardProjection(), stopSearchProjection?.(), stopLocalBulk?.(), stopDocumentOutbox?.()])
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
    realtime?.close()
    quoteCache?.close()
    if (authRedis?.isOpen) authRedis.destroy()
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
