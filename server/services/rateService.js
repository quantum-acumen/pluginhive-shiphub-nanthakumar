import mongoose from 'mongoose'
import { HttpError } from '../errors.js'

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
      return carrierClient.getRates(shipment)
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
      const rates = await carrierClient.getRates(shipment)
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
