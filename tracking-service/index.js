import { databaseAddress, runStartupMigrations } from '../server/db/databaseAddress.js'
import { createServer } from 'node:http'
import { DeleteMessageCommand, GetQueueAttributesCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import { createTrackingDatabase } from './db.js'
import { createDocumentStore } from './s3.js'
import { createTrackingProcessor } from './processor.js'
import { createTrackingHttpApp } from './httpApp.js'
import { createStructuredLogger } from '../observability/logger.js'
import { context, SpanKind } from '@opentelemetry/api'
import { startTracing, stopTracing, extractTrace, startSpan } from '../observability/tracing.js'
import { recordOperationFailure, setQueueDepth } from '../observability/metrics.js'

const required = (name) => {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  return value
}

const port = Number(process.env.TRACKING_SERVICE_PORT ?? 4008)
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('TRACKING_SERVICE_PORT must be an integer between 1 and 65535.')
}
const host = process.env.TRACKING_SERVICE_HOST ?? '0.0.0.0'
const region = required('AWS_REGION')
const queueUrl = required('TRACKING_QUEUE_URL')
const visibilityTimeout = Number(process.env.TRACKING_VISIBILITY_TIMEOUT_SECONDS ?? 60)
if (!Number.isInteger(visibilityTimeout) || visibilityTimeout < 1 || visibilityTimeout > 43_200) {
  throw new Error('TRACKING_VISIBILITY_TIMEOUT_SECONDS must be an integer from 1 to 43200.')
}
const dlqUrl = process.env.TRACKING_DLQ_URL?.trim()
const internalSecret = required('INTERNAL_EVENT_SECRET')
const internalUrl = required('ORDER_SERVICE_INTERNAL_URL')
const db = createTrackingDatabase({
  connectionString: databaseAddress(process.env, 'TRACKING_DATABASE_URL'),
  connectionTimeoutMs: Number(process.env.POSTGRES_CONNECTION_TIMEOUT_MS ?? 5000),
  poolMax: Number(process.env.POSTGRES_POOL_MAX ?? 10),
})
const documents = createDocumentStore({
  bucket: required('TRACKING_DOCUMENTS_BUCKET'),
  region,
  endpoint: process.env.S3_ENDPOINT?.trim() || undefined,
  forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
  signedUrlSeconds: Number(process.env.TRACKING_SIGNED_URL_SECONDS ?? 300),
})
const sqs = new SQSClient({ region })
const logger = createStructuredLogger('tracking-service')
db.pool.on('error', (error) => {
  logger.warn('Tracking PostgreSQL connection closed', {
    outcome: 'database_connection_error',
    code: error.code ?? error.name,
  })
})

async function refreshQueueDepth(queue, url) {
  try {
    const { Attributes } = await sqs.send(new GetQueueAttributesCommand({
      QueueUrl: url,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    }), { abortSignal: AbortSignal.timeout(2000) })
    setQueueDepth(
      queue,
      Number(Attributes?.ApproximateNumberOfMessages ?? 0),
      Number(Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0),
    )
  } catch (error) {
    logger.warn('Could not refresh tracking queue metrics', {
      outcome: 'queue_metrics_failed',
      queue,
      code: error.name,
    })
  }
}

async function main() {
  await startTracing('tracking-service')
  if (runStartupMigrations(process.env)) await db.initialize()
  else await db.pool.query('SELECT 1')
  const app = createTrackingHttpApp({
    database: db,
    documentStore: documents,
    internalSecret,
    signedUrlSeconds: Number(process.env.TRACKING_SIGNED_URL_SECONDS ?? 300),
    checkQueue: async () => sqs.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn'] }),
      { abortSignal: AbortSignal.timeout(5000) }),
    checkStorage: documents.check,
  })
  const server = createServer(app)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  logger.info('Tracking Service started', { host, port, outcome: 'started' })
  const checkStorage = () => documents.check().catch((error) => {
    logger.warn('Tracking storage probe failed', { code: error.name })
  })
  void checkStorage()
  const storageChecks = setInterval(checkStorage, 30_000)
  storageChecks.unref()
  const processor = createTrackingProcessor({
    database: db,
    documentStore: documents,
    orderServiceInternalUrl: internalUrl,
    internalSecret,
    logger,
  })
  let stopping = false
  const stopPolling = new AbortController()
  const stop = () => { stopping = true; stopPolling.abort(); clearInterval(storageChecks) }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  while (!stopping) {
    let batch
    try {
      // Tracking Step 03 -> Long-poll SQS for queued carrier and shipment document events.
      batch = await sqs.send(new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 20,
        VisibilityTimeout: visibilityTimeout,
        AttributeNames: ['ApproximateReceiveCount'],
      }), { abortSignal: AbortSignal.any([stopPolling.signal, AbortSignal.timeout(25_000)]) })
    } catch (error) {
      if (stopping) break
      logger.error('Failed to receive tracking messages', { outcome: 'receive_failed', error })
      await new Promise((resolve) => setTimeout(resolve, 3000))
      continue
    }
    const queueMetrics = [refreshQueueDepth('main', queueUrl)]
    if (dlqUrl) queueMetrics.push(refreshQueueDepth('dlq', dlqUrl))
    const processing = (batch.Messages ?? []).map(async (message) => {
      let envelope
      const attributes = { 'messaging.system': 'aws.sqs', 'messaging.operation': 'process' }
      try {
        envelope = JSON.parse(message.Body ?? '')
        attributes.correlationId = envelope?.correlationId ?? ''
        const parent = envelope?.traceContext ? extractTrace(envelope.traceContext) : undefined
        const processEvent = () => startSpan('tracking.process', () => processor.process(envelope), attributes, SpanKind.CONSUMER)
        const result = parent ? await context.with(parent, processEvent) : await processEvent()
        if (result.deferred) return
        // Tracking Step 08 -> Acknowledge the message after processing succeeds. Unacknowledged work can be delivered again.
        await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }),
          { abortSignal: AbortSignal.timeout(5000) })
      } catch (error) {
        recordOperationFailure()
        logger.error('Tracking message processing failed', {
          outcome: 'message_retry',
          sqsMessageId: message.MessageId ?? null,
          eventId: envelope?.eventId ?? null,
          correlationId: envelope?.correlationId ?? null,
          error,
        })
      }
    })
    await Promise.all([...queueMetrics, ...processing])
  }
  await new Promise((resolve) => server.close(resolve))
}

main().catch((error) => {
  logger.error('Tracking Service failed to start', { outcome: 'startup_failed', error })
  process.exitCode = 1
}).finally(async () => {
  sqs.destroy()
  documents.destroy()
  await db.pool.end()
  await stopTracing()
})
