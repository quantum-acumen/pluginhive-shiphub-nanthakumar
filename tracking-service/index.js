import { createServer } from 'node:http'
import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import { createTrackingDatabase } from './db.js'
import { createDocumentStore } from './s3.js'
import { createTrackingProcessor } from './processor.js'
import { createTrackingHttpApp } from './httpApp.js'

const required = (name) => {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  return value
}

const port = Number(process.env.TRACKING_SERVICE_PORT ?? 4008)
const host = process.env.TRACKING_SERVICE_HOST ?? '0.0.0.0'
const region = required('AWS_REGION')
const queueUrl = required('TRACKING_QUEUE_URL')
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

async function main() {
  await db.initialize()
  const app = createTrackingHttpApp({
    database: db,
    documentStore: documents,
    internalSecret,
    signedUrlSeconds: Number(process.env.TRACKING_SIGNED_URL_SECONDS ?? 300),
  })
  const server = createServer(app)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  console.info(JSON.stringify({ service: 'tracking-service', outcome: 'started', host, port }))
  const processor = createTrackingProcessor({
    database: db,
    documentStore: documents,
    orderServiceInternalUrl: internalUrl,
    internalSecret,
    logger: console,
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
    } catch (error) {
      console.error(JSON.stringify({ service: 'tracking-service', outcome: 'receive_failed', error: error.message }))
      await new Promise((resolve) => setTimeout(resolve, 3000))
      continue
    }
    await Promise.all((batch.Messages ?? []).map(async (message) => {
      let envelope
      try {
        envelope = JSON.parse(message.Body ?? '')
        await processor.process(envelope)
        await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }))
      } catch (error) {
        console.error(JSON.stringify({
          service: 'tracking-service',
          outcome: 'message_retry',
          sqsMessageId: message.MessageId ?? null,
          eventId: envelope?.eventId ?? null,
          correlationId: envelope?.correlationId ?? null,
          error: error.message,
        }))
      }
    }))
  }
  await new Promise((resolve) => server.close(resolve))
}

main().catch((error) => {
  console.error(JSON.stringify({ service: 'tracking-service', outcome: 'startup_failed', error: error.message }))
  process.exitCode = 1
}).finally(async () => {
  sqs.destroy()
  documents.destroy()
  await db.pool.end()
})
