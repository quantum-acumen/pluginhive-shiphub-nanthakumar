import { GetQueueAttributesCommand, SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs'
import { injectTrace } from '../../observability/tracing.js'
import { setQueueDepth, recordTrackingEventAccepted } from '../../observability/metrics.js'
import { carrierEventKey } from '../../tracking-service/message.js'

export function createTrackingQueue({ queueUrl, region, client } = {}) {
  if (!queueUrl || !region) throw new Error('Tracking SQS queue URL and AWS region are required.')
  const sqs = client ?? new SQSClient({ region })
  const send = async (message, signal) => {
      const traceContext = injectTrace({})
      // Tracking Step 02A -> Publish the envelope with its queue timestamp and trace context. Document events share this sender.
      const result = await sqs.send(new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify({
          ...message,
          queuedAt: new Date().toISOString(),
          ...(Object.keys(traceContext).length ? { traceContext } : {}),
        }),
      }), ...(signal ? [{ abortSignal: signal }] : []))
      return { messageId: result.MessageId }
  }
  return {
    enqueueEvent: send,
    async check() {
      await sqs.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn'] }))
    },
    async getDepth() {
      const result = await sqs.send(new GetQueueAttributesCommand({
        QueueUrl: queueUrl,
        AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
      }))
      const depth = {
        visible: Number(result.Attributes?.ApproximateNumberOfMessages ?? 0),
        inFlight: Number(result.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0),
      }
      setQueueDepth('main', depth.visible, depth.inFlight)
      return depth
    },
    async enqueue(event, carrierCode, correlationId) {
      const result = await send({
        type: 'carrier.tracking-received',
        version: 1,
        eventId: carrierEventKey(carrierCode, event),
        occurredAt: event.occurredAt,
        correlationId,
        payload: { event, carrierCode },
      })
      recordTrackingEventAccepted()
      return result
    },
  }
}
