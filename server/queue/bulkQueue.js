import { setTimeout as sleep } from 'node:timers/promises'
import {
  ChangeMessageVisibilityCommand, DeleteMessageCommand, GetQueueAttributesCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient,
} from '@aws-sdk/client-sqs'
import mongoose from 'mongoose'
import { context } from '@opentelemetry/api'
import { extractTrace, startSpan } from '../../observability/tracing.js'
import { setQueueDepth } from '../../observability/metrics.js'
import { BulkJob } from '../models/BulkJob.js'
import { bulkLeaseMs } from '../services/bulkJobs.js'
import { logger } from '../logger.js'

const visibility = bulkLeaseMs / 1000

export function startBulkQueues({ urls, region, processJob, client = new SQSClient({ region }), jobs = BulkJob }) {
  const stop = new AbortController()
  const loops = Object.entries(urls).flatMap(([kind, QueueUrl]) => {
    const run = async (action) => {
      while (!stop.signal.aborted) {
        try { await action() } catch (error) {
          if (!stop.signal.aborted) logger.warn('Bulk queue operation failed', { kind, code: error.code ?? error.name })
          await sleep(2000, undefined, { signal: stop.signal }).catch(() => {})
        }
      }
    }
    return [
      run(async () => {
        const { Attributes } = await client.send(new GetQueueAttributesCommand({
          QueueUrl, AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
        }), { abortSignal: stop.signal })
        setQueueDepth(`bulk-${kind}`, Number(Attributes?.ApproximateNumberOfMessages ?? 0),
          Number(Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0))
        await sleep(15000, undefined, { signal: stop.signal }).catch(() => {})
      }),
      run(async () => {
        const now = new Date()
        // Claim only publication time. The job remains publishable after a crash or a failed SQS send.
        const job = await jobs.findOneAndUpdate({
          kind, publishAfter: { $lte: now },
          $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }],
        }, { $set: { publishAfter: new Date(Date.now() + 180_000) } }, { sort: { publishAfter: 1 }, returnDocument: 'after' }).lean()
        if (!job) {
          await sleep(1000, undefined, { signal: stop.signal }).catch(() => {})
          return
        }
        try {
          await context.with(extractTrace(job.traceContext ?? {}), () => client.send(new SendMessageCommand({
            QueueUrl, MessageBody: JSON.stringify({
              jobId: String(job._id), generation: job.generation, traceContext: job.traceContext, correlationId: job.correlationId,
            }),
          })))
        } catch (error) {
          await jobs.updateOne({ _id: job._id, generation: job.generation, publishAfter: job.publishAfter },
            { $set: { publishAfter: new Date(Date.now() + 5000), dispatchDelayed: true } })
          throw error
        }
      }),
      run(async () => {
        const { Messages = [] } = await client.send(new ReceiveMessageCommand({
          QueueUrl, WaitTimeSeconds: 20, VisibilityTimeout: visibility, MaxNumberOfMessages: 1,
        }), { abortSignal: stop.signal })
        for (const message of Messages) {
          const payload = JSON.parse(message.Body)
          if (typeof payload.jobId !== 'string' || !mongoose.isObjectIdOrHexString(payload.jobId) ||
              !Number.isSafeInteger(payload.generation) || payload.generation < 1) {
            throw new Error('Invalid bulk message.')
          }
          logger.debug('Bulk job message received', { kind, jobId: payload.jobId, generation: payload.generation, correlationId: payload.correlationId })
          const receipt = { QueueUrl, ReceiptHandle: message.ReceiptHandle }
          const extendVisibility = () => client.send(new ChangeMessageVisibilityCommand({
            ...receipt, VisibilityTimeout: visibility,
          }))
          const finished = await context.with(extractTrace(payload.traceContext ?? {}), () => startSpan(
            'bulk.job.process', () => processJob(kind, payload, extendVisibility, stop.signal),
            { 'bulk.kind': kind, correlationId: payload.correlationId ?? '' },
          ))
          if (finished === false) {
            await client.send(new ChangeMessageVisibilityCommand({ ...receipt, VisibilityTimeout: 0 }))
          } else await client.send(new DeleteMessageCommand(receipt))
        }
      }),
    ]
  })
  return async () => {
    stop.abort()
    await Promise.all(loops)
    client.destroy()
  }
}
