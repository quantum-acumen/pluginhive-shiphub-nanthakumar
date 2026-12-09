import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs'

export function createTrackingQueue({ queueUrl, region, client } = {}) {
  if (!queueUrl || !region) throw new Error('Tracking SQS queue URL and AWS region are required.')
  const sqs = client ?? new SQSClient({ region })
  return {
    async enqueue(event, carrierCode, correlationId) {
      const result = await sqs.send(new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify({ event, carrierCode, correlationId: correlationId ?? null }),
      }))
      return { messageId: result.MessageId }
    },
  }
}
