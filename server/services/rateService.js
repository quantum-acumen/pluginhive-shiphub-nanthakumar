import mongoose from 'mongoose'
import { carrierCodes } from '../constants/carrierCodes.js'
import { HttpError } from '../errors.js'
import { createCircuitBreaker } from './circuitBreaker.js'
import { logger } from '../logger.js'
import { rateCacheKey } from './rateCache.js'
import { recordCacheResult } from '../../observability/metrics.js'
import { startSpan } from '../../observability/tracing.js'
import { sortRates } from './rateMoney.js'

const dimensionFields = ['lengthCm', 'widthCm', 'heightCm']

function validateDimensions(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Package dimensions are required.',
    )
  }
  const errors = []
  for (const field of dimensionFields) {
    if (
      typeof input[field] !== 'number' ||
      !Number.isFinite(input[field]) ||
      input[field] <= 0 ||
      input[field] > 300
    ) {
      errors.push(`${field} must be greater than 0 and no more than 300 cm.`)
    }
  }
  const unknownFields = Object.keys(input).filter(
    (field) => !dimensionFields.includes(field),
  )
  if (unknownFields.length) errors.push(`Unsupported fields: ${unknownFields.join(', ')}.`)
  if (errors.length) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Package dimensions are invalid.', errors)
  }
  return {
    lengthCm: input.lengthCm,
    widthCm: input.widthCm,
    heightCm: input.heightCm,
  }
}

export function createRateService({ orderService, carrierClient, cache, listPermittedCarriers, baseRates }) {
  const breakers = new Map(carrierCodes.map((code) => [code, createCircuitBreaker({
    threshold: 3,
    resetAfterMs: 15000,
    onStateChange: (state) => logger.warn('Carrier rate circuit state changed', { carrierCode: code, outcome: 'circuit_state', state }),
  })]))

  async function permittedCarriers(sellerId) {
    // Rate Comparison Step 04 -> Read the seller's active carrier permissions from PostgreSQL.
    const permitted = await listPermittedCarriers(sellerId)
    if (!permitted.length) {
      throw new HttpError(409, 'NO_ACTIVE_CARRIERS', 'No active carriers are assigned to this seller. Contact an administrator to request access.')
    }
    const carriers = permitted.filter(({ code }) => breakers.has(code))
    if (!carriers.length) {
      throw new HttpError(409, 'NO_CARRIER_RATE_INTEGRATIONS', 'The carriers assigned to this seller do not have a rate integration configured.')
    }
    return carriers
  }

  async function rateShopping(shipment, sellerId, carriers) {
    const key = rateCacheKey(shipment, sellerId, carriers)
    if (cache?.available) {
      try {
        // Rate Comparison Step 05 -> Read the seller- and permission-scoped Redis quote. A cache failure falls through to carrier calls.
        const cached = await startSpan('rate-cache.lookup', async (span) => {
          const value = await cache.get(key)
          span.setAttribute('cache.hit', Boolean(value))
          return value
        }, { 'cache.system': 'redis' })
        if (cached) {
          recordCacheResult('hit')
          logger.info('Rate shopping cache hit', { outcome: 'rate_cache_hit' })
          return {
            rates: cached.rates.filter(({ carrierCode }) => carriers.includes(carrierCode)),
            unavailableCarriers: [],
          }
        }
      } catch (error) {
        logger.warn('Rate cache lookup failed; querying carriers', { outcome: 'rate_cache_error', code: error.code ?? error.name })
      }
    }
    recordCacheResult('miss')
    logger.info('Rate shopping cache miss', { outcome: 'rate_cache_miss' })
    // Rate Comparison Step 06 -> Query permitted carriers in parallel with circuit breakers, then recheck permissions before returning quotes.
    const results = await Promise.all(carriers.map(async (carrierCode) => {
      try {
        const rate = await breakers.get(carrierCode).execute(async () => {
          for (let attempt = 0; ; attempt += 1) {
            try {
              return await carrierClient.getRateForCarrier(shipment, carrierCode)
            } catch (error) {
              if (attempt >= 1 || !(error.status >= 500 || error.name === 'TimeoutError')) throw error
              await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)))
            }
          }
        })
        return { carrierCode, rate: rate?.carrierCode === carrierCode ? rate : null }
      } catch (error) {
        logger.warn('Carrier rate request failed', { carrierCode, outcome: 'carrier_rate_failure', code: error.code ?? null, status: error.status ?? null, error })
        return { carrierCode, error }
      }
    }))
    const rates = results.flatMap(({ rate }) => rate ? [rate] : [])
    const unavailableCarriers = results.filter(({ error }) => error).map(({ carrierCode, error }) => ({
      carrierCode,
      reason: error.code === 'CARRIER_CIRCUIT_OPEN' ? 'circuit_open' : 'unavailable',
    }))
    if (unavailableCarriers.length) logger.warn('Some carrier rates are unavailable', { outcome: 'partial_carrier_rates', unavailableCarriers })
    const result = { rates, unavailableCarriers }
    if (!unavailableCarriers.length && cache?.available) {
      try { await cache.set(key, result) } catch (error) {
        logger.warn('Could not populate rate cache', { outcome: 'rate_cache_error', code: error.code ?? error.name })
      }
    }
    return result
  }

  async function getOrderShipment(id, dimensionsInput, sellerId) {
    if (!mongoose.isObjectIdOrHexString(id)) {
      throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
    }
    const dimensions = validateDimensions(dimensionsInput)
    const order = await orderService.getOrder(id, undefined, sellerId)
    if (order.status !== 'Pending') {
      throw new HttpError(
        409,
        'ORDER_NOT_RATEABLE',
        'Carrier rates are only available for pending orders.',
      )
    }
    return {
      order,
      shipment: {
        origin: order.origin,
        destination: order.destination,
        packageCount: order.packageCount,
        weightKg: order.weightKg,
        dimensions,
        ...(order.productCategory ? { productCategory: order.productCategory } : {}),
      },
    }
  }

  async function authorizedRates(order, shipment) {
    const carriers = await permittedCarriers(order.sellerId)
    const configured = baseRates ? await baseRates.configuredCarriers(carriers.map(({ code }) => code)) : new Map()
    const legacy = carriers.filter(({ code }) => !configured.has(code)).map(({ code }) => code)
    const results = await Promise.all([
      legacy.length ? rateShopping(shipment, order.sellerId, legacy) : { rates: [], unavailableCarriers: [] },
      ...carriers.filter(({ code }) => configured.has(code)).map(async (carrier) => {
        const result = baseRates.quote(carrier, configured.get(carrier.code), shipment)
        if (!result.rates.length) return result
        try {
          await breakers.get(carrier.code).execute(() => carrierClient.checkCarrierAvailability(shipment, carrier.code))
          return result
        } catch (error) {
          return { rates: [], unavailableCarriers: [...result.unavailableCarriers,
            ...result.rates.map(({ serviceName }) => ({ carrierCode: carrier.code, serviceName,
              reason: error.code === 'CARRIER_CIRCUIT_OPEN' ? 'circuit_open' : 'unavailable' }))] }
        }
      }),
    ])
    const current = (await permittedCarriers(order.sellerId)).map(({ code }) => code)
    const rates = results.flatMap((item) => item.rates).filter(({ carrierCode }) => current.includes(carrierCode))
    const unavailableCarriers = results.flatMap((item) => item.unavailableCarriers).filter(({ carrierCode }) => current.includes(carrierCode))
    // Return the existing outage error only when all reported failures are technical.
    if (!rates.length && unavailableCarriers.length && unavailableCarriers.every(({ reason }) => ['unavailable', 'circuit_open'].includes(reason))) {
      throw new HttpError(503, 'ALL_CARRIERS_UNAVAILABLE', 'All carrier rate services are currently unavailable. Please try again shortly.')
    }
    return { rates: rates.sort(sortRates), unavailableCarriers }
  }

  return {
    async getRates(orderId, dimensions, sellerId) {
      // Rate Comparison Step 03 -> Validate dimensions and load the Pending order under the request's seller scope.
      const { order, shipment } = await getOrderShipment(orderId, dimensions, sellerId)
      return authorizedRates(order, shipment)
    },
    // Rate Selection Step 03 -> Validate the rate identifier and reconstruct the shipment using the persisted order.
    async selectRate(orderId, input, sellerId) {
      if (
        !input ||
        typeof input !== 'object' ||
        typeof input.rateId !== 'string' ||
        !/^RATE-[\da-f]{16}$/i.test(input.rateId)
      ) {
        throw new HttpError(400, 'INVALID_RATE', 'rateId must be a valid carrier rate identifier.')
      }
      const { order, shipment } = await getOrderShipment(
        orderId,
        input.dimensions,
        sellerId,
      )
      // Rate Selection Step 04 -> Recheck permitted quotes and reject a stale or unavailable rate ID.
      const { rates } = await authorizedRates(order, shipment)
      const selected = rates.find(({ rateId }) => rateId === input.rateId)
      if (!selected) {
        throw new HttpError(
          409,
          'RATE_UNAVAILABLE',
          'The selected carrier rate is no longer available. Request rates again.',
        )
      }
      return orderService.selectOrderRate(
        order.id,
        {
          ...selected,
          pricingBreakdown: selected.pricingBreakdown ?? { baseRate: selected.price, total: selected.price },
          dimensions: shipment.dimensions,
          selectedAt: new Date().toISOString(),
        },
        sellerId ?? order.sellerId,
        undefined,
        order,
      )
    },
  }
}
