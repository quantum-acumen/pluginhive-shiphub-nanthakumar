import mongoose from 'mongoose'
import { HttpError } from '../errors.js'
import { createCircuitBreaker } from './circuitBreaker.js'
import { logger } from '../logger.js'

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

export function createRateService({ orderService, carrierClient }) {
  const carriers = ['swiftship', 'parcelpost', 'greenfreight']
  const breakers = new Map(carriers.map((code) => [code, createCircuitBreaker({
    threshold: 3,
    resetAfterMs: 15000,
    onStateChange: (state) => logger.warn(JSON.stringify({ carrierCode: code, outcome: 'circuit_state', state })),
  })]))

  async function rateShopping(shipment) {
    if (typeof carrierClient.getRateForCarrier !== 'function') {
      return { rates: await carrierClient.getRates(shipment), unavailableCarriers: [] }
    }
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
        return { carrierCode, rate }
      } catch (error) {
        logger.warn(JSON.stringify({ carrierCode, outcome: 'carrier_rate_failure', code: error.code ?? null, status: error.status ?? null, message: error.message }))
        return { carrierCode, error }
      }
    }))
    const rates = results.flatMap(({ rate }) => rate ? [rate] : []).sort((left, right) => left.price - right.price)
    const unavailableCarriers = results.filter(({ error }) => error).map(({ carrierCode, error }) => ({
      carrierCode,
      reason: error.code === 'CARRIER_CIRCUIT_OPEN' ? 'circuit_open' : 'unavailable',
    }))
    if (!rates.length && unavailableCarriers.length) {
      logger.error(JSON.stringify({ outcome: 'all_carriers_unavailable', carrierCodes: unavailableCarriers.map(({ carrierCode }) => carrierCode) }))
      throw new HttpError(503, 'ALL_CARRIERS_UNAVAILABLE', 'All carrier rate services are currently unavailable. Please try again shortly.', unavailableCarriers.map(({ carrierCode }) => `${carrierCode} is unavailable.`))
    }
    if (unavailableCarriers.length) logger.warn(JSON.stringify({ outcome: 'partial_carrier_rates', unavailableCarriers }))
    return { rates, unavailableCarriers }
  }

  async function getOrderShipment(id, dimensionsInput, sellerId) {
    if (!mongoose.isObjectIdOrHexString(id)) {
      throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
    }
    const dimensions = validateDimensions(dimensionsInput)
    const order = await orderService.getOrder(id, undefined, sellerId)
    if (['In Transit', 'Delivered', 'Cancelled'].includes(order.status)) {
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
      },
    }
  }

  return {
    async getRates(orderId, dimensions, sellerId) {
      const { shipment } = await getOrderShipment(orderId, dimensions, sellerId)
      const result = await rateShopping(shipment)
      return typeof carrierClient.getRateForCarrier === 'function' ? result : result.rates
    },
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
      const rates = (await rateShopping(shipment)).rates
      const selectedRate = rates.find((rate) => rate.rateId === input.rateId)
      if (!selectedRate) {
        throw new HttpError(
          409,
          'RATE_UNAVAILABLE',
          'The selected carrier rate is no longer available. Request rates again.',
        )
      }
      return orderService.selectOrderRate(
        order.id,
        {
          ...selectedRate,
          dimensions: shipment.dimensions,
          selectedAt: new Date().toISOString(),
        },
        sellerId,
      )
    },
  }
}
