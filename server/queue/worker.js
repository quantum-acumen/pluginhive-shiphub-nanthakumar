import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import { connectMongo, disconnectMongo } from '../db/mongo.js'
import { createPostgresPool, initializePostgres } from '../db/postgres.js'
import { connectWithRetry } from '../db/retry.js'
import { loadConfig } from '../config.js'
import { configureLogger, logger } from '../logger.js'
import { createShipmentService } from '../services/shipmentService.js'
import { classifyTrackingFailure } from './trackingFailure.js'
import { shipmentRepository } from '../repositories/shipmentRepository.js'
import * as orderService from '../services/orderService.js'

const config = loadConfig(process.env, { worker: true })

if (!config.trackingQueueUrl || !config.awsRegion) {
  throw new Error('TRACKING_QUEUE_URL and AWS_REGION are required to run the tracking worker.')
}
configureLogger(config.logLevel, [config.jwtSecret, config.internalEventSecret])
const sqs = new SQSClient({ region: config.awsRegion })
const pool = createPostgresPool(config.databaseUrl, config.postgresConnectionTimeoutMs, config.postgresPoolMax)

async function publishUpdate(shipment, event) {
  if (!config.internalEventSecret) return
  const statusMap = { Delivered: 'Delivered', Cancelled: 'Cancelled', PickedUp: 'In Transit', InTransit: 'In Transit', OutForDelivery: 'In Transit', Exception: 'In Transit' }
  const response = await fetch(new URL('/internal/events/shipment-status', config.apiInternalUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-ShipHub-Internal-Event': config.internalEventSecret },
    body: JSON.stringify({
      sellerId: String(shipment.sellerId), orderId: String(shipment.orderId),
      orderStatus: statusMap[shipment.status] ?? shipment.status,
      shipmentStatus: shipment.status, eventId: event.eventId,
      occurredAt: event.occurredAt,
    }),
    signal: AbortSignal.timeout(3000),
  })
  if (!response.ok) throw new Error(`Dashboard notification failed (${response.status}).`)
}

async function main() {
  await Promise.all([
    connectWithRetry(() => connectMongo(config.mongodbUri, config.mongoServerSelectionTimeoutMs), 'MongoDB', {
      attempts: config.databaseConnectAttempts, delayMs: config.databaseRetryDelayMs,
    }),
    connectWithRetry(async () => { await pool.query('SELECT 1'); await initializePostgres(pool) }, 'PostgreSQL', {
      attempts: config.databaseConnectAttempts, delayMs: config.databaseRetryDelayMs,
    }),
  ])
  const shipmentService = createShipmentService({
    orderService,
    carrierClient: {},
  })
  logger.info(JSON.stringify({ service: 'tracking-worker', outcome: 'started' }))
  while (!stopping) {
    let batch
    try {
      batch = await sqs.send(new ReceiveMessageCommand({
        QueueUrl: config.trackingQueueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 20,
        VisibilityTimeout: config.trackingVisibilityTimeoutSeconds,
        AttributeNames: ['ApproximateReceiveCount'],
      }))
    } catch (error) {
      logger.error(JSON.stringify({ service: 'tracking-worker', outcome: 'receive_failed', error: error.message }))
      await new Promise((resolve) => setTimeout(resolve, 3000))
      continue
    }
    await Promise.all((batch.Messages ?? []).map(async (message) => {
      let envelope
      try { envelope = JSON.parse(message.Body ?? '') } catch { envelope = null }
      const event = envelope?.event
      const attempt = Number(message.Attributes?.ApproximateReceiveCount ?? 1)
      const context = {
        eventId: event?.eventId ?? null, orderId: null, shipmentId: null,
        sqsMessageId: message.MessageId ?? null, attempt,
        correlationId: envelope?.correlationId ?? null,
      }
      logger.info(JSON.stringify({ ...context, outcome: 'received' }))
      try {
        if (!event || typeof envelope.carrierCode !== 'string') throw Object.assign(new Error('Invalid queue message.'), { status: 400 })
        const knownShipment = typeof event.trackingNumber === 'string'
          ? await shipmentRepository.findByTrackingNumber(event.trackingNumber)
          : null
        if (knownShipment) {
          context.orderId = String(knownShipment.orderId)
          context.shipmentId = String(knownShipment._id ?? knownShipment.id)
        }
        const result = await shipmentService.processCarrierEvent(event, envelope.carrierCode)
        const shipment = result.shipment
        context.orderId = String(shipment.orderId)
        context.shipmentId = String(shipment.id)
        if (result.duplicate) {
          logger.info(JSON.stringify({ ...context, outcome: 'duplicate' }))
        } else {
          logger.info(JSON.stringify({ ...context, outcome: 'processed' }))
          try { await publishUpdate(shipment, event) } catch (error) {
            logger.error(JSON.stringify({ ...context, outcome: 'notification_failed', error: error.message }))
          }
        }
        await sqs.send(new DeleteMessageCommand({ QueueUrl: config.trackingQueueUrl, ReceiptHandle: message.ReceiptHandle }))
      } catch (error) {
        const permanent = classifyTrackingFailure(error) === 'permanent'
        logger.error(JSON.stringify({ ...context, outcome: permanent ? 'failed' : 'retried', errorCode: error.code ?? null, error: error.message }))
        // Leave the message undeleted. SQS retries transient errors and moves
        // poison messages to the configured DLQ after its redrive threshold.
      }
    }))
  }
}

let stopping = false
process.once('SIGTERM', () => { stopping = true })
process.once('SIGINT', () => { stopping = true })
main().catch(async (error) => {
  logger.error('Tracking worker failed to start:', error)
  process.exitCode = 1
}).finally(async () => {
  sqs.destroy()
  await Promise.allSettled([pool.end(), disconnectMongo()])
})
