import { calculateCarrierBaseRate, validateCarrierRateConfiguration } from '../../services/carrierRatePricing.js'
import { sortRates } from '../../services/rateMoney.js'

const day = '2026-12-20'
const draft = {
  serviceName: 'Test Priority', zone: 'Local', currency: 'USD', pricingType: 'linear', basePrice: 15,
  pricePerKg: 3, minimumWeightKg: 0, maximumWeightKg: 10, volumetricDivisor: 5000,
  roundingIncrementKg: 0.5, deliveryDays: 2, effectiveStart: day, effectiveEnd: '2026-12-31',
  isActive: true,
}
const shipment = {
  origin: 'Austin', destination: 'Dallas', weightKg: 5, dimensions: { lengthCm: 10, widthCm: 10, heightCm: 10 },
}
const quote = (input, values = {}) => calculateCarrierBaseRate(validateCarrierRateConfiguration({ ...draft, ...input }), { ...shipment, ...values }, day)

test('prices the greater of volumetric and actual weight after applying minimum and rounding', () => {
  expect(quote({})).toMatchObject({ price: 30, chargeableWeightKg: 5, volumetricWeightKg: 0.2 })
  expect(quote({ minimumWeightKg: 0.75 }, { weightKg: 0.2 })).toMatchObject({ price: 18, chargeableWeightKg: 1 })
  expect(quote({ volumetricDivisor: 4000 }, {
    weightKg: 0.1, dimensions: { lengthCm: 22, widthCm: 20, heightCm: 20 },
  })).toMatchObject({ price: 22.5, chargeableWeightKg: 2.5, volumetricWeightKg: 2.2 })
  expect(quote({ maximumWeightKg: 5.1 }, { weightKg: 5.05 })).toEqual({ reason: 'unsupported_weight' })
})

test('uses only slab prices, excluding each lower limit and including its upper limit', () => {
  const input = { pricingType: 'slab', slabs: [{ fromKg: 0, toKg: 0.5, price: 5 }, { fromKg: 0.5, toKg: 1, price: 8 }] }
  expect(quote(input, { weightKg: 0.5 }).price).toBe(5)
  expect(quote(input, { weightKg: 0.501 }).price).toBe(8)
  expect(quote(input, { weightKg: 2 })).toEqual({ reason: 'no_matching_slab' })
  expect(() => validateCarrierRateConfiguration({ ...draft, ...input,
    slabs: [input.slabs[0], { fromKg: 0.4, toKg: 1, price: 8 }],
  })).toThrow(expect.objectContaining({ code: 'OVERLAPPING_WEIGHT_SLABS' }))
})

test.each([
  [{ currency: 'XYZ' }, 'INVALID_RATE_CURRENCY'],
  [{ currency: 'JPY', basePrice: 1.1 }, 'INVALID_RATE_PRICE'],
  [{ basePrice: -1 }, 'INVALID_RATE_PRICE'],
  [{ volumetricDivisor: 0 }, 'INVALID_VOLUMETRIC_DIVISOR'],
  [{ effectiveEnd: '2026-12-19' }, 'INVALID_RATE_DATES'],
  [{ effectiveStart: '2026-02-30' }, 'INVALID_RATE_DATES'],
  [{ pricingType: 'slab', slabs: [{ fromKg: 1, toKg: 1, price: 1 }] }, 'INVALID_WEIGHT_SLAB'],
])('rejects invalid base rate options %j', (input, code) => {
  expect(() => validateCarrierRateConfiguration({ ...draft, ...input })).toThrow(expect.objectContaining({ code }))
})

test('respects effective dates, activity, zone, category and dimension restrictions', () => {
  expect(quote({ isActive: false })).toEqual({ reason: 'inactive_service' })
  expect(quote({ effectiveStart: '2026-12-21' })).toEqual({ reason: 'ineffective_configuration' })
  expect(quote({ effectiveEnd: day }).price).toBe(30)
  expect(quote({ origins: ['Other city'] })).toEqual({ reason: 'unsupported_origin' })
  expect(quote({ destinations: ['Other city'] })).toEqual({ reason: 'unsupported_destination' })
  expect(quote({ productCategories: ['books'] })).toEqual({ reason: 'unsupported_product_category' })
  expect(quote({ productCategories: ['Books'], origins: ['Austin'] }, { productCategory: ' Books ' }).price).toBe(30)
  expect(quote({ maximumDimensions: { lengthCm: 9, widthCm: 10, heightCm: 10 } })).toEqual({ reason: 'unsupported_dimensions' })
})

test('sorts prices within each currency', () => {
  expect([{ currency: 'USD', price: 1 }, { currency: 'EUR', price: 99 }, { currency: 'EUR', price: 2 }].sort(sortRates))
    .toEqual([{ currency: 'EUR', price: 2 }, { currency: 'EUR', price: 99 }, { currency: 'USD', price: 1 }])
})
