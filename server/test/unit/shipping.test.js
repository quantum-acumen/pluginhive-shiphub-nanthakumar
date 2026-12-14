import { createHmac } from 'node:crypto'
import { jest } from '@jest/globals'
import {
  calculateRates,
  createMockLabel,
} from '../../../carrier-mock/rates.js'
import { deliverWebhook } from '../../../carrier-mock/webhooks.js'
import { carrierCodes } from '../../constants/carrierCodes.js'
import { carrierWebhookAuth } from '../../middleware/carrierWebhookAuth.js'
import { createRateService } from '../../services/rateService.js'
import { createShipmentService } from '../../services/shipmentService.js'

const sellerId = 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a'
const listPermittedCarriers = async () => carrierCodes.map((code) => ({ code }))
const order = {
  sellerId,
  id: '65f1a2b3c4d5e6f7890a1234',
  orderNumber: 'SH-2026-ABC12345',
  origin: 'Austin, TX',
  destination: 'Dallas, TX',
  packageCount: 2,
  weightKg: 8,
  status: 'Pending',
}
const dimensions = { lengthCm: 30, widthCm: 20, heightCm: 15 }
const input = { ...order, dimensions }

test('carrier webhook authentication verifies the exact raw body signature', () => {
  const previousSecret = process.env.CARRIER_WEBHOOK_SECRET
  process.env.CARRIER_WEBHOOK_SECRET = 'test-webhook-secret'
  try {
    const rawBody = Buffer.from('{"eventId":"event-1"}')
    const signature = createHmac('sha256', 'test-webhook-secret')
      .update(rawBody)
      .digest('hex')
    let accepted = false
    let rejected

    carrierWebhookAuth(
      { rawBody, get: () => signature },
      {},
      (error) => {
        rejected = error
        accepted = !error
      },
    )
    expect(accepted).toBe(true)
    expect(rejected).toBeUndefined()

    carrierWebhookAuth(
      { rawBody, get: () => '0'.repeat(64) },
      {},
      (error) => {
        rejected = error
      },
    )
    expect(rejected).toMatchObject({
      status: 401,
      code: 'INVALID_WEBHOOK_SIGNATURE',
    })
  } finally {
    if (previousSecret === undefined) {
      delete process.env.CARRIER_WEBHOOK_SECRET
    } else {
      process.env.CARRIER_WEBHOOK_SECRET = previousSecret
    }
  }
})

test('mock carrier rates respond to weight and dimensions and remain comparable', () => {
  const rates = calculateRates(input)
  const heavier = calculateRates({ ...input, weightKg: 18 })
  expect(rates.map(({ carrierCode }) => carrierCode).sort()).toEqual([...carrierCodes].sort())
  expect(rates.map((rate) => rate.price)).toEqual(
    [...rates.map((rate) => rate.price)].sort((left, right) => left - right),
  )
  expect(heavier[0].price).toBeGreaterThan(rates[0].price)
  expect(() => calculateRates({ ...input, dimensions: { ...dimensions, heightCm: 0 } }))
    .toThrow('Shipment details are invalid.')
})

test('mock label references are deterministic and require a current rate', () => {
  const rate = calculateRates(input)[0]
  const labelInput = {
    ...input,
    orderNumber: 'SH-2026-ABC12345',
    rateId: rate.rateId,
  }
  const first = createMockLabel(labelInput)
  const retry = createMockLabel(labelInput)

  expect(retry).toMatchObject({
    trackingNumber: first.trackingNumber,
    labelReference: first.labelReference,
    rateId: rate.rateId,
  })
  expect(() => createMockLabel({ ...labelInput, rateId: 'RATE-ffffffffffffffff' }))
    .toThrow('The selected carrier rate is no longer available.')
})

test('carrier rate service selects only a current quote for the seller order', async () => {
  const rate = calculateRates(input)[0]
  const selectOrderRate = jest.fn(async (_id, selected) => ({
    ...order,
    selectedRate: selected,
  }))
  const orderService = {
    getOrder: jest.fn(async () => order),
    selectOrderRate,
  }
  const carrierClient = { getRateForCarrier: jest.fn(async (_shipment, code) => code === rate.carrierCode ? rate : null) }
  const service = createRateService({ orderService, carrierClient, listPermittedCarriers })

  await expect(service.getRates(order.id, dimensions, sellerId)).resolves.toEqual({ rates: [rate], unavailableCarriers: [] })
  const selected = await service.selectRate(
    order.id,
    { rateId: rate.rateId, dimensions },
    sellerId,
  )
  expect(selected.selectedRate).toMatchObject({
    rateId: rate.rateId,
    dimensions,
    carrierName: rate.carrierName,
  })
  expect(orderService.getOrder).toHaveBeenCalledWith(
    order.id,
    undefined,
    sellerId,
  )
  expect(selectOrderRate).toHaveBeenCalledWith(
    order.id,
    expect.objectContaining({ rateId: rate.rateId }),
    sellerId,
    undefined,
    order,
  )
})

test('rate shopping serves repeated complete quotes from cache and falls back when Redis fails', async () => {
  const rate = calculateRates(input)[0]
  const values = new Map()
  const cache = {
    available: true,
    get: jest.fn(async (key) => values.get(key) ?? null),
    set: jest.fn(async (key, value) => values.set(key, value)),
  }
  const carrierClient = { getRateForCarrier: jest.fn(async (_shipment, code) => code === rate.carrierCode ? rate : null) }
  const service = createRateService({
    orderService: { getOrder: async () => order },
    carrierClient,
    cache,
    listPermittedCarriers: async () => [{ code: rate.carrierCode }],
  })

  await expect(service.getRates(order.id, dimensions, sellerId)).resolves.toEqual({ rates: [rate], unavailableCarriers: [] })
  await expect(service.getRates(order.id, dimensions, sellerId)).resolves.toEqual({ rates: [rate], unavailableCarriers: [] })
  expect(carrierClient.getRateForCarrier).toHaveBeenCalledTimes(1)
  expect(cache.get).toHaveBeenCalledTimes(2)

  cache.get.mockRejectedValueOnce(new Error('Redis stopped'))
  values.clear()
  await expect(service.getRates(order.id, dimensions, sellerId)).resolves.toEqual({ rates: [rate], unavailableCarriers: [] })
  expect(carrierClient.getRateForCarrier).toHaveBeenCalledTimes(2)
})

test('carrier rate service returns partial rates and identifies the unavailable carrier', async () => {
  const rates = calculateRates(input)
  const orderService = { getOrder: jest.fn(async () => order) }
  const carrierClient = {
    getRateForCarrier: jest.fn(async (_shipment, code) => {
      if (code === 'parcelpost') throw Object.assign(new Error('down'), { status: 503, code: 'CARRIER_UNAVAILABLE' })
      return rates.find((rate) => rate.carrierCode === code) ?? null
    }),
  }
  const service = createRateService({ orderService, carrierClient, listPermittedCarriers })
  await expect(service.getRates(order.id, dimensions, sellerId)).resolves.toEqual({
    rates: rates.filter((rate) => rate.carrierCode !== 'parcelpost'),
    unavailableCarriers: [{ carrierCode: 'parcelpost', reason: 'unavailable' }],
  })
})

test('rate service rejects invalid dimensions and stale quotes', async () => {
  const orderService = {
    getOrder: async () => order,
    selectOrderRate: jest.fn(),
  }
  const service = createRateService({
    orderService,
    carrierClient: { getRateForCarrier: async () => null },
    listPermittedCarriers,
  })

  await expect(
    service.getRates(order.id, { ...dimensions, widthCm: -1 }, sellerId),
  ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
  await expect(
    service.selectRate(
      order.id,
      { rateId: 'RATE-0123456789abcdef', dimensions },
      sellerId,
    ),
  ).rejects.toMatchObject({ status: 409, code: 'RATE_UNAVAILABLE' })
})

test('label generation is idempotent and shipment events enforce transitions', async () => {
  const rate = calculateRates(input)[0]
  let savedShipment = null
  let generatedLabel
  let failShipmentWrite = true
  const repository = {
    findByOrder: async () => savedShipment,
    findByTrackingNumber: async () => savedShipment,
    create: async (data) => {
      if (failShipmentWrite) throw new Error('Temporary shipment storage failure')
      savedShipment = {
        _id: '65f1a2b3c4d5e6f7890a9999',
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }
      return savedShipment
    },
    applyEvent: async (_id, allowedStatuses, event) => {
      if (savedShipment.events.some((existing) => existing.eventId === event.eventId)) {
        return { shipment: savedShipment, duplicate: true }
      }
      if (!allowedStatuses.includes(savedShipment.status)) return null
      savedShipment.status = event.status
      savedShipment.events.push(event)
      return { shipment: savedShipment, duplicate: false }
    },
  }
  const ratedOrder = { ...order, selectedRate: { ...rate, dimensions } }
  const orderService = {
    getOrder: async () => ratedOrder,
    getOrderForLabel: async () => ({ order: ratedOrder, generatedLabel }),
    reserveLabel: async () => 'reservation',
    saveGeneratedLabel: async (_order, label) => (generatedLabel = label),
    updateOrderStatus: jest.fn(async (_id, input) => ({
      ...order,
      status: input.status,
    })),
  }
  const carrierClient = {
    createLabel: jest.fn(async () => ({
      ...createMockLabel({ ...input, orderNumber: order.orderNumber, rateId: rate.rateId }),
    })),
  }
  const service = createShipmentService({
    orderService,
    carrierClient,
    repository,
    listPermittedCarriers,
  })

  await expect(service.createLabel(order.id, sellerId)).rejects.toThrow('Temporary shipment storage failure')
  failShipmentWrite = false
  const firstLabel = await service.createLabel(order.id, sellerId)
  const replayedLabel = await service.createLabel(order.id, sellerId)
  expect(firstLabel.replayed).toBe(false)
  expect(replayedLabel.replayed).toBe(true)
  expect(carrierClient.createLabel).toHaveBeenCalledTimes(1)

  const event = {
    eventId: 'event-1',
    trackingNumber: firstLabel.shipment.trackingNumber,
    eventType: 'PICKED_UP',
    occurredAt: new Date().toISOString(),
    message: 'Picked up',
  }
  const accepted = await service.processCarrierEvent(event, rate.carrierCode)
  const duplicate = await service.processCarrierEvent(event, rate.carrierCode)
  expect(accepted.shipment.status).toBe('PickedUp')
  expect(duplicate.duplicate).toBe(true)
  expect(orderService.updateOrderStatus).toHaveBeenCalledWith(
    order.id,
    { status: 'In Transit' },
    undefined,
    sellerId,
  )

  await expect(
    service.processCarrierEvent(
      {
        ...event,
        eventId: 'event-too-soon',
        eventType: 'DELIVERED',
      },
      rate.carrierCode,
    ),
  ).rejects.toMatchObject({ status: 409, code: 'INVALID_SHIPMENT_TRANSITION' })
})

test('mock carrier webhook retries temporary errors with exponential backoff and signs the body', async () => {
  const event = {
    eventId: 'event-id',
    carrierCode: 'swiftship',
    trackingNumber: 'TRK-123',
    eventType: 'IN_TRANSIT',
  }
  const attempts = [500, 503, 200]
  const wait = jest.fn(async () => {})
  const fetchImpl = jest.fn(async (_url, options) => {
    const expected = createHmac('sha256', 'webhook-secret')
      .update(options.body)
      .digest('hex')
    expect(options.headers['X-Carrier-Signature']).toBe(expected)
    return new Response('', { status: attempts.shift() })
  })

  const result = await deliverWebhook(event, {
    baseUrl: 'http://api:4000/api/v1/webhooks/carriers/',
    secret: 'webhook-secret',
    fetchImpl,
    wait,
  })

  expect(result).toEqual({ delivered: true, attempts: 3 })
  expect(fetchImpl).toHaveBeenCalledTimes(3)
  expect(wait.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([200, 400])
})

test('mock carrier stops retrying permanent webhook errors', async () => {
  const fetchImpl = jest.fn(async () => new Response('', { status: 401 }))
  const wait = jest.fn()
  const result = await deliverWebhook(
    { carrierCode: 'swiftship', eventId: 'event-id' },
    { baseUrl: 'http://api/webhook', secret: 'secret', fetchImpl, wait },
  )
  expect(result).toEqual({ delivered: false, attempts: 1, status: 401 })
  expect(wait).not.toHaveBeenCalled()
})

test('quote cache and selection use the current carrier allowlist for the persisted seller', async () => {
  const rates = calculateRates(input)
  const quote = rates.find(({ carrierCode }) => carrierCode === 'swiftship')
  let allowed = ['swiftship', 'portal_carrier']
  const entries = new Map()
  const getRateForCarrier = jest.fn(async (_shipment, code) => rates.find(({ carrierCode }) => carrierCode === code))
  const selectOrderRate = jest.fn()
  const service = createRateService({
    orderService: { getOrder: async () => order, selectOrderRate },
    carrierClient: { getRateForCarrier },
    listPermittedCarriers: async (id) => id === sellerId ? allowed.map((code) => ({ code })) : [],
    cache: {
      available: true,
      get: async (key) => entries.get(key),
      set: async (key, value) => entries.set(key, value),
    },
  })

  await expect(service.getRates(order.id, dimensions)).resolves.toEqual({ rates: [quote], unavailableCarriers: [] })
  expect(getRateForCarrier.mock.calls.map(([, code]) => code)).toEqual(['swiftship'])
  allowed = ['parcelpost']
  await expect(service.selectRate(order.id, { rateId: quote.rateId, dimensions }, sellerId))
    .rejects.toMatchObject({ code: 'RATE_UNAVAILABLE' })
  expect(selectOrderRate).not.toHaveBeenCalled()
  expect(getRateForCarrier.mock.calls.map(([, code]) => code)).toEqual(['swiftship', 'parcelpost'])
  allowed = ['portal_carrier']
  await expect(service.getRates(order.id, dimensions, sellerId))
    .rejects.toMatchObject({ code: 'NO_CARRIER_RATE_INTEGRATIONS' })
  allowed = []
  await expect(service.getRates(order.id, dimensions, sellerId))
    .rejects.toMatchObject({ code: 'NO_ACTIVE_CARRIERS' })
  expect(getRateForCarrier).toHaveBeenCalledTimes(2)
})

test.each([
  ['swiftship', 'CARRIER_NOT_PERMITTED'],
  ['portal_carrier', 'CARRIER_INTEGRATION_UNAVAILABLE'],
])('label generation rejects %s before using the carrier API', async (carrierCode, expectedError) => {
  const createLabel = jest.fn()
  const releaseLabel = jest.fn()
  const service = createShipmentService({
    orderService: {
      getOrderForLabel: async () => ({
        order: { ...order, selectedRate: { carrierCode } },
      }),
      reserveLabel: async () => 'reservation',
      releaseLabel,
    },
    carrierClient: { createLabel },
    repository: { findByOrder: async () => null },
    listPermittedCarriers: async () => [{ code: 'portal_carrier' }],
  })
  await expect(service.createLabel(order.id, sellerId))
    .rejects.toMatchObject({ code: expectedError })
  expect(createLabel).not.toHaveBeenCalled()
  expect(releaseLabel).toHaveBeenCalledWith(order.id, 'reservation')
})
