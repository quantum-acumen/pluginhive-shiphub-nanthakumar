import { SendMessageCommand } from '@aws-sdk/client-sqs'
import { createTrackingQueue } from '../../queue/trackingQueue.js'

test('tracking webhook producer queues the validated envelope without processing it', async () => {
  let command
  const queue = createTrackingQueue({
    queueUrl: 'https://sqs.us-east-1.amazonaws.com/123/shiphub-tracking-events',
    region: 'us-east-1',
    client: { send: async (value) => { command = value; return { MessageId: 'sqs-message-1' } } },
  })
  const event = { eventId: 'event-1', trackingNumber: 'TRK-1', eventType: 'IN_TRANSIT', occurredAt: '2026-12-10T00:00:00.000Z' }
  await expect(queue.enqueue(event, 'swiftship', 'correlation-1')).resolves.toEqual({ messageId: 'sqs-message-1' })
  expect(command).toBeInstanceOf(SendMessageCommand)
  const queued = JSON.parse(command.input.MessageBody)
  expect(queued).toEqual(expect.objectContaining({
    type: 'carrier.tracking-received',
    version: 1,
    eventId: 'carrier:event-1',
    occurredAt: event.occurredAt,
    correlationId: 'correlation-1',
    payload: { event, carrierCode: 'swiftship' },
  }))
  expect(Number.isFinite(Date.parse(queued.queuedAt))).toBe(true)
})
