import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs'

export function createTrackingQueue({ queueUrl, region, client } = {}) {
  if (!queueUrl || !region) throw new Error('Tracking SQS queue URL and AWS region are required.')
  const sqs = client ?? new SQSClient({ region })
  const send = async (message) => {
      const result = await sqs.send(new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify(message),
      }))
      return { messageId: result.MessageId }
  }
  return {
    enqueueEvent: send,
    async enqueue(event, carrierCode, correlationId) {
      return send({
        type: 'carrier.tracking-received',
        version: 1,
        eventId: `carrier:${event.eventId}`,
        occurredAt: event.occurredAt,
        correlationId,
        payload: { event, carrierCode },
      })
    },
  }
}
