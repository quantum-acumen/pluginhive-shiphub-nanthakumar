import { jest } from '@jest/globals'
import { createRateCache, RATE_CACHE_TTL_SECONDS } from '../../services/rateCache.js'
import { createRateService } from '../../services/rateService.js'
import { createReferenceService } from '../../services/referenceService.js'
import { logger } from '../../logger.js'
import { fixtureCatalog } from '../fixtures/carrierCatalog.js'

const order = {
  id: '65f1a2b3c4d5e6f7890a1234', sellerId: 'a7f74b15-b2e1-4d3b-ae28-78ca9724ef7a',
  status: 'Pending', origin: 'Austin', destination: 'Dallas', packageCount: 1, weightKg: 2,
}
const carrier = { id: '123', code: 'parcelpost', name: 'ParcelPost' }
const dimensions = { lengthCm: 10, widthCm: 10, heightCm: 10 }

function setup() {
  const values = new Map()
  const redis = {
    isReady: true,
    mGet: jest.fn(async (keys) => keys.map((key) => values.get(key) ?? null)),
    set: jest.fn(async (key, value) => values.set(key, value)),
    scanIterator: jest.fn(async function* ({ MATCH }) {
      const parts = MATCH.split(':')
      yield [...values.keys()].filter((key) => key.split(':').every((item, index) => parts[index] === '*' || parts[index] === item))
    }),
    unlink: jest.fn(async (keys) => keys.forEach((key) => values.delete(key))),
    withCommandOptions() { return this },
  }
  const quoteCache = createRateCache({ client: redis })
  const baseRates = fixtureCatalog()
  const selectOrderRate = jest.fn(async (_id, confirmed) => ({ selectedRate: confirmed }))
  const service = createRateService({
    orderService: { getOrder: async () => order, selectOrderRate }, listPermittedCarriers: async () => [carrier],
    carrierClient: { async checkCarrierAvailability() {} }, baseRates, quoteCache,
  })
  const [configuration] = baseRates.records.get(carrier.code)
  const compare = (size = dimensions) => service.getRates(order.id, size, order.sellerId)
  const select = (rateId) => service.selectRate(order.id, { dimensions, rateId }, order.sellerId)
  return { values, redis, quoteCache, compare, select, selectOrderRate, configuration }
}

test('comparison keeps quotes in Redis with an order and catalog scoped TTL; selection saves only a recalculated quote', async () => {
  const { values, redis, compare, select, selectOrderRate, configuration } = setup()
  const { rates: [quote] } = await compare()
  const [key, raw] = [...values][0]
  expect(key).toBe(`shiphub:quotes:v1:${order.sellerId}:${order.id}:${carrier.id}:${configuration.serviceName}:${configuration.id}:1`)
  expect(redis.set).toHaveBeenCalledWith(key, raw, { EX: RATE_CACHE_TTL_SECONDS })
  expect(RATE_CACHE_TTL_SECONDS).toBe(60)
  expect(selectOrderRate).not.toHaveBeenCalled()
  expect((await compare()).rates[0]).toMatchObject({ rateId: quote.rateId, price: quote.price })
  expect(redis.set).toHaveBeenCalledTimes(1)

  const cached = JSON.parse(raw)
  cached.quote.price = 1
  values.set(key, JSON.stringify(cached))
  const reads = redis.mGet.mock.calls.length
  const result = await select(quote.rateId)
  expect(redis.mGet.mock.calls).toHaveLength(reads)
  expect(result.selectedRate).toMatchObject({ rateId: quote.rateId, price: quote.price })
  expect(selectOrderRate).toHaveBeenCalledTimes(1)
  expect((await compare({ ...dimensions, heightCm: 70 })).rates[0].rateId).not.toBe(quote.rateId)
})

test('a failed invalidation keeps its TTL and an older cached revision cannot be selected', async () => {
  const { values, redis, quoteCache, compare, select, selectOrderRate, configuration } = setup()
  const { rates: [quote] } = await compare()
  const [oldKey] = values.keys()
  redis.unlink.mockRejectedValueOnce(Object.assign(new Error('Redis timeout'), { code: 'TIMEOUT' }))
  const warn = jest.spyOn(logger, 'warn')
  try {
    configuration.basePrice += 10
    configuration.revision += 1
    await quoteCache.invalidate({ carrierId: carrier.id, serviceId: configuration.serviceName })
    expect(values.has(oldKey)).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('invalidation failed'),
      expect.objectContaining({ outcome: 'quote_cache_invalidation_failed', code: 'TIMEOUT' }))
    await expect(select(quote.rateId)).rejects.toMatchObject({
      status: 409, code: 'RATE_UNAVAILABLE', message: 'Rate updated, please compare again.',
    })
    expect(selectOrderRate).not.toHaveBeenCalled()
    expect((await compare()).rates[0].price).toBeGreaterThan(quote.price)
    expect([...values.keys()].some((key) => key.endsWith(':2'))).toBe(true)
  } finally {
    warn.mockRestore()
  }
})

test('Redis down still returns quotes and accepts a current selection without storing comparison results', async () => {
  const { redis, values, compare, select, selectOrderRate } = setup()
  redis.isReady = false
  const { rates: [quote] } = await compare()
  expect(quote.price).toBeGreaterThan(0)
  expect(values.size).toBe(0)
  expect(redis.mGet).not.toHaveBeenCalled()
  expect(redis.set).not.toHaveBeenCalled()
  await select(quote.rateId)
  expect(selectOrderRate).toHaveBeenCalledTimes(1)
})

test('carrier edits and seller assignment changes invalidate only the affected cache keys', async () => {
  const { values, quoteCache, compare } = setup()
  const references = createReferenceService({
    async updateCarrier(id) { return { id } },
    async deleteCarrier() { return true },
    async updateSeller(id) { return { id } },
  }, { quoteCache })
  await compare()
  const [key] = values.keys()
  const otherCarrier = key.replace(':123:', ':456:')
  const otherSeller = key.replace(order.sellerId, 'another-seller')
  values.set(otherCarrier, values.get(key))
  await references.updateCarrier(carrier.id, { name: 'Renamed' })
  expect([...values.keys()]).toEqual([otherCarrier])
  await compare()
  await references.deleteCarrier(carrier.id)
  expect([...values.keys()]).toEqual([otherCarrier])
  values.set(otherSeller, 'another seller quote')
  await references.updateSeller(order.sellerId, { carrierIds: [] })
  expect([...values.keys()]).toEqual([otherSeller])
})
