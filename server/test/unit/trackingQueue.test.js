import { SendMessageCommand } from '@aws-sdk/client-sqs'
import { createTrackingQueue } from '../../queue/trackingQueue.js'

test('tracking webhook producer queues the validated envelope without processing it', async () => {
  let command
  const queue = createTrackingQueue({
    queueUrl: 'https://sqs.us-east-1.amazonaws.com/123/shiphub-tracking-events',
    region: 'us-east-1',
    client: { send: async (value) => { command = value; return { MessageId: 'sqs-message-1' } } },
  })
  const event = { eventId: 'event-1', trackingNumber: 'TRK-1', eventType: 'IN_TRANSIT' }
  await expect(queue.enqueue(event, 'swiftship', 'correlation-1')).resolves.toEqual({ messageId: 'sqs-message-1' })
  expect(command).toBeInstanceOf(SendMessageCommand)
  expect(JSON.parse(command.input.MessageBody)).toEqual({ event, carrierCode: 'swiftship', correlationId: 'correlation-1' })
})
