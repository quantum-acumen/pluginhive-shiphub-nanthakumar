import { validateOrderInput } from '../../utils/validations.js'
import { parseBulkUpload } from '../../services/bulkUpload.js'
import { resolveWebhookUrl } from '../../services/webhookEndpoint.js'

test('parses quoted CSV, UTF-8 BOM, and numerical values without changing row numbers', () => {
  const csv = '\uFEFFcustomerName,weightKg,dimensions\r\n"Customer, ""A""",1.5,"{""lengthCm"":10}"\r\nBad,2'
  expect(parseBulkUpload('csv', csv)).toEqual([
    { input: { customerName: 'Customer, "A"', weightKg: 1.5, dimensions: { lengthCm: 10 } } },
    { error: 'Column count does not match the header.' },
  ])
  expect(() => parseBulkUpload('csv', 'customerName,customerName\na,b')).toThrow('sample CSV')
  expect(() => parseBulkUpload('csv', 'customerName\n"unclosed')).toThrow('unclosed')
})

test('accepts JSON arrays, keeps invalid rows for reports, and bounds inputs', () => {
  expect(parseBulkUpload('json', '[null,{"customerName":"A"}]')).toEqual([{ input: null }, { input: { customerName: 'A' } }])
  expect(() => parseBulkUpload('json', '{}')).toThrow('JSON array')
  expect(() => parseBulkUpload('json', '[' + ' '.repeat(262144) + ']')).toThrow('256 KiB')
  expect(() => parseBulkUpload('json', JSON.stringify(Array(251).fill({})))).toThrow('250')
})

test('rejects cross-border bulk rows and obsolete customs columns', () => {
  const address = { name: 'Customer', street: '10 Main Street', city: 'Detroit', region: 'MI', postalCode: '48201', countryCode: 'US' }
  const domestic = { customerName: address.name, origin: address.city, destination: address.city,
    shipmentDate: '2026-12-20', estimatedDelivery: '2026-12-22', packageCount: 1, weightKg: 1,
    senderAddress: address, receiverAddress: address, dimensions: { lengthCm: 10, widthCm: 10, heightCm: 10 },
    productId: '65f1a2b3c4d5e6f7890a0001', productQuantity: 1 }
  const crossBorder = { ...domestic, receiverAddress: { ...address, city: 'Windsor', region: 'ON', postalCode: 'N9A 1A1', countryCode: 'CA' } }
  const [accepted, rejected] = parseBulkUpload('json', JSON.stringify([domestic, crossBorder]))
  expect(validateOrderInput(accepted.input)).toMatchObject({ shipmentType: 'DOMESTIC' })
  expect(() => validateOrderInput(rejected.input)).toThrow('ShipHub only supports shipments within the same country.')
  expect(() => parseBulkUpload('csv', 'customerName,customs\nCustomer,{}')).toThrow('sample CSV')
})

test('prevents webhook targets from reaching internal hosts after DNS resolution', async () => {
  for (const address of ['127.0.0.1', '169.254.169.254', '100.64.0.1', '10.0.0.1', '192.168.0.1', '::1']) {
    await expect(resolveWebhookUrl('https://public.example.com/hook', async () => ['8.8.8.8', address])).rejects.toMatchObject({ code: 'INVALID_WEBHOOK_URL' })
  }
  for (const url of ['http://public.example.com', 'https://127.0.0.1', 'https://user@public.example.com', 'https://public.example.com:444']) {
    await expect(resolveWebhookUrl(url, async () => ['8.8.8.8'])).rejects.toMatchObject({ code: 'INVALID_WEBHOOK_URL' })
  }
  await expect(resolveWebhookUrl('https://public.example.com/hook', async () => ['8.8.8.8'])).resolves.toMatchObject({ address: '8.8.8.8' })
})

test('acknowledges a bulk queue receipt only after durable processing returns', async () => {
  const { startBulkQueues } = await import('../../queue/bulkQueue.js')
  const jobId = '65f1a2b3c4d5e6f7890a0001'
  const calls = []
  let finish
  const processed = new Promise((resolve) => { finish = resolve })
  let received
  const client = {
    send: async (command, options) => {
      switch (command.constructor.name) {
        case 'GetQueueAttributesCommand': return {}
        case 'ReceiveMessageCommand':
          if (!received) {
            received = true
            return { Messages: [{ Body: JSON.stringify({ jobId, generation: 1 }), ReceiptHandle: 'receipt' }] }
          }
          await new Promise((resolve) => options.abortSignal.addEventListener('abort', resolve, { once: true }))
          return {}
        case 'DeleteMessageCommand':
          calls.push('ack')
          finish(calls.slice())
          return {}
        default: throw new Error('Unexpected SQS command ' + command.constructor.name)
      }
    },
    destroy() {},
  }
  const stop = startBulkQueues({
    urls: { import: 'https://example.test/queue' }, client, jobs: { findOneAndUpdate: () => ({ lean: async () => null }) },
    processJob: async (kind, payload, extendVisibility, signal) => {
      expect(kind).toBe('import')
      expect(payload).toEqual({ jobId, generation: 1 })
      expect(signal.aborted).toBe(false)
      calls.push('processed')
    },
  })
  try { await expect(processed).resolves.toEqual(['processed', 'ack']) }
  finally { await stop() }
})
