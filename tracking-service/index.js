import { createServer } from 'node:http'
import { DeleteMessageCommand, GetQueueAttributesCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import { createTrackingDatabase } from './db.js'
import { createDocumentStore } from './s3.js'
import { createTrackingProcessor } from './processor.js'
import { createTrackingHttpApp } from './httpApp.js'
import { createStructuredLogger } from '../observability/logger.js'
import { startTracing, stopTracing, extractTrace, startSpan } from '../observability/tracing.js'
import { setQueueDepth } from '../observability/metrics.js'

const required = (name) => {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  return value
}

const port = Number(process.env.TRACKING_SERVICE_PORT ?? 4008)
const host = process.env.TRACKING_SERVICE_HOST ?? '0.0.0.0'
const region = required('AWS_REGION')
const queueUrl = required('TRACKING_QUEUE_URL')
const dlqUrl = process.env.TRACKING_DLQ_URL?.trim()
const internalSecret = required('INTERNAL_EVENT_SECRET')
const internalUrl = required('ORDER_SERVICE_INTERNAL_URL')
const db = createTrackingDatabase({
  connectionString: required('TRACKING_DATABASE_URL'),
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

async function main() {
  await startTracing('tracking-service')
  await db.initialize()
  const app = createTrackingHttpApp({
    database: db,
    documentStore: documents,
    internalSecret,
    signedUrlSeconds: Number(process.env.TRACKING_SIGNED_URL_SECONDS ?? 300),
    checkQueue: async () => sqs.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn'] })),
  })
  const server = createServer(app)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  logger.info('Tracking Service started', { host, port, outcome: 'started' })
  const processor = createTrackingProcessor({
    database: db,
    documentStore: documents,
    orderServiceInternalUrl: internalUrl,
    internalSecret,
    logger,
  })
  let stopping = false
  const stop = () => { stopping = true }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  while (!stopping) {
    let batch
    try {
      batch = await sqs.send(new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 20,
        VisibilityTimeout: Number(process.env.TRACKING_VISIBILITY_TIMEOUT_SECONDS ?? 60),
        AttributeNames: ['ApproximateReceiveCount'],
      }))
      const depth = await sqs.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'] }))
      setQueueDepth('main', Number(depth.Attributes?.ApproximateNumberOfMessages ?? 0), Number(depth.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0))
      if (dlqUrl) {
        const dlqDepth = await sqs.send(new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'] }))
        setQueueDepth('dlq', Number(dlqDepth.Attributes?.ApproximateNumberOfMessages ?? 0), Number(dlqDepth.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0))
      }
    } catch (error) {
      logger.error('Failed to receive tracking messages', { outcome: 'receive_failed', error })
      await new Promise((resolve) => setTimeout(resolve, 3000))
      continue
    }
    await Promise.all((batch.Messages ?? []).map(async (message) => {
      let envelope
      try {
        envelope = JSON.parse(message.Body ?? '')
        const parent = envelope?.traceContext ? extractTrace(envelope.traceContext) : undefined
        if (parent) {
          const { context } = await import('@opentelemetry/api')
          await context.with(parent, () => startSpan('tracking.process', () => processor.process(envelope), { 'messaging.system': 'aws.sqs', 'messaging.operation': 'process' }))
        } else await startSpan('tracking.process', () => processor.process(envelope), { 'messaging.system': 'aws.sqs', 'messaging.operation': 'process' })
        await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }))
      } catch (error) {
        logger.error('Tracking message processing failed', {
          outcome: 'message_retry',
          sqsMessageId: message.MessageId ?? null,
          eventId: envelope?.eventId ?? null,
          correlationId: envelope?.correlationId ?? null,
          error,
        })
      }
    }))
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
