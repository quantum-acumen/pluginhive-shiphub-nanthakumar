import { createHmac } from 'node:crypto'
import { jest } from '@jest/globals'
import { createMockLabel } from '../../../carrier-mock/rates.js'
import { deliverWebhook } from '../../../carrier-mock/webhooks.js'
import { carrierCodes, calculateRates, fixtureCatalog } from '../fixtures/carrierCatalog.js'
import { carrierWebhookAuth } from '../../middleware/carrierWebhookAuth.js'
import { createRateService as rateService } from '../../services/rateService.js'
import { createShipmentService } from '../../services/shipmentService.js'
import profiles from '../../db/migrations/legacy-carrier-rate-cards.json' with { type: 'json' }

const permittedCarrier = (code) => ({ code, name: profiles.find((profile) => profile.code === code)?.name })
const createRateService = (options) => rateService({ baseRates: fixtureCatalog(), ...options })

const sellerId = 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a'
const listPermittedCarriers = async () => carrierCodes.map(permittedCarrier)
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

test('catalog rates respond to weight and dimensions and remain comparable', () => {
  const rates = calculateRates(input)
  const heavier = calculateRates({ ...input, weightKg: 18 })
  expect(rates.map(({ carrierCode }) => carrierCode).sort()).toEqual([...carrierCodes].sort())
  expect(rates.map((rate) => rate.price)).toEqual(
    [...rates.map((rate) => rate.price)].sort((left, right) => left - right),
  )
  expect(heavier[0].price).toBeGreaterThan(rates[0].price)
  expect(() => calculateRates({ ...input, dimensions: { ...dimensions, heightCm: 0 } }))
    .toThrow('Check the shipment locations, weight and package dimensions.')
})

test('mock label references are deterministic and require a confirmed service', () => {
  const rate = calculateRates(input)[0]
  const labelInput = {
    ...input,
    orderNumber: 'SH-2026-ABC12345',
    rateId: rate.rateId,
    configuredService: rate,
  }
  const first = createMockLabel(labelInput)
  const retry = createMockLabel(labelInput)

  expect(retry).toMatchObject({
    trackingNumber: first.trackingNumber,
    labelReference: first.labelReference,
    rateId: rate.rateId,
  })
  expect(() => createMockLabel({ ...labelInput, configuredService: undefined }))
    .toThrow('A confirmed carrier service and rate ID are required.')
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
  const carrierClient = { checkCarrierAvailability: jest.fn(async () => {}) }
  const service = createRateService({ orderService, carrierClient, listPermittedCarriers: async () => [permittedCarrier(rate.carrierCode)] })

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

test('rate shopping reads changed catalog prices and rejects an earlier unselected quote', async () => {
  const baseRates = fixtureCatalog()
  const carrierClient = { checkCarrierAvailability: jest.fn(async () => {}) }
  const service = createRateService({ baseRates, orderService: { getOrder: async () => order }, carrierClient,
    listPermittedCarriers: async () => [permittedCarrier('parcelpost')] })
  const { rates: [first] } = await service.getRates(order.id, dimensions, sellerId)
  const [configuration] = baseRates.records.get('parcelpost')
  configuration.basePrice += 5
  configuration.revision += 1
  const { rates: [updated] } = await service.getRates(order.id, dimensions, sellerId)
  expect(updated.price).toBeGreaterThan(first.price)
  expect(updated.rateId).not.toBe(first.rateId)
  await expect(service.selectRate(order.id, { rateId: first.rateId, dimensions }, sellerId))
    .rejects.toMatchObject({ code: 'RATE_UNAVAILABLE' })
})

test('carrier rate service returns partial rates and identifies the unavailable carrier', async () => {
  const rates = calculateRates(input)
  const orderService = { getOrder: jest.fn(async () => order) }
  const carrierClient = {
    checkCarrierAvailability: jest.fn(async (_shipment, code) => {
      if (code === 'parcelpost') throw Object.assign(new Error('down'), { status: 503, code: 'CARRIER_UNAVAILABLE' })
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
    carrierClient: { checkCarrierAvailability: async () => {} },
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
    async applyCarrierEvent(trackingNumber, carrierCode, allowed, event) {
      if (savedShipment?.trackingNumber !== trackingNumber || savedShipment.carrierCode !== carrierCode) return null
      return (await this.applyEvent(savedShipment._id, allowed, event)) ?? { shipment: savedShipment, rejected: true }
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
    createLabel: jest.fn(async (input) => createMockLabel(input)),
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

test('quote calculation and selection use the current carrier allowlist for the persisted seller', async () => {
  const rates = calculateRates(input)
  const quote = rates.find(({ carrierCode }) => carrierCode === 'swiftship')
  let allowed = ['swiftship', 'portal_carrier']
  const checkCarrierAvailability = jest.fn(async () => {})
  const selectOrderRate = jest.fn()
  const service = createRateService({
    orderService: { getOrder: async () => order, selectOrderRate },
    carrierClient: { checkCarrierAvailability },
    listPermittedCarriers: async (id) => id === sellerId ? allowed.map(permittedCarrier) : [],
  })

  await expect(service.getRates(order.id, dimensions)).resolves.toEqual({ rates: [quote], unavailableCarriers: [] })
  expect(checkCarrierAvailability.mock.calls.map(([, code]) => code)).toEqual(['swiftship'])
  allowed = ['parcelpost']
  await expect(service.selectRate(order.id, { rateId: quote.rateId, dimensions }, sellerId))
    .rejects.toMatchObject({ code: 'RATE_UNAVAILABLE' })
  expect(selectOrderRate).not.toHaveBeenCalled()
  expect(checkCarrierAvailability.mock.calls.map(([, code]) => code)).toEqual(['swiftship', 'parcelpost'])
  allowed = ['portal_carrier']
  await expect(service.getRates(order.id, dimensions, sellerId))
    .rejects.toMatchObject({ code: 'NO_CARRIER_RATE_INTEGRATIONS' })
  allowed = []
  await expect(service.getRates(order.id, dimensions, sellerId))
    .rejects.toMatchObject({ code: 'NO_ACTIVE_CARRIERS' })
  expect(checkCarrierAvailability).toHaveBeenCalledTimes(2)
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
    listPermittedCarriers: async () => [{ code: 'portal_carrier', hasRateIntegration: false }],
  })
  await expect(service.createLabel(order.id, sellerId))
    .rejects.toMatchObject({ code: expectedError })
  expect(createLabel).not.toHaveBeenCalled()
  expect(releaseLabel).toHaveBeenCalledWith(order.id, 'reservation')
})
