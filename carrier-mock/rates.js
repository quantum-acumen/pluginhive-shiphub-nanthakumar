import { createHash } from 'node:crypto'

export const carrierProfiles = [
  {
    code: 'swiftship',
    name: 'SwiftShip',
    serviceName: 'Express',
    basePrice: 12.5,
    pricePerKg: 2.4,
    volumetricFactor: 0.08,
    deliveryDays: 1,
    maximumWeightKg: 70,
  },
  {
    code: 'parcelpost',
    name: 'ParcelPost',
    serviceName: 'Ground',
    basePrice: 6.25,
    pricePerKg: 1.15,
    volumetricFactor: 0.04,
    deliveryDays: 4,
    maximumWeightKg: 25,
  },
  {
    code: 'greenfreight',
    name: 'GreenFreight',
    serviceName: 'Eco Saver',
    basePrice: 8.75,
    pricePerKg: 1.35,
    volumetricFactor: 0.03,
    deliveryDays: 5,
    maximumWeightKg: 500,
  },
  {
    code: 'abc_post',
    name: 'Abc parcel service',
    serviceName: 'Priority',
    basePrice: 15.0,
    pricePerKg: 3.0,
    volumetricFactor: 0.1,
    deliveryDays: 2,
    maximumWeightKg: 100,
  }
]

function validateShipment(input) {
  const errors = []
  for (const field of ['origin', 'destination']) {
    if (
      typeof input?.[field] !== 'string' ||
      !input[field].trim() ||
      input[field].trim().length > 120
    ) {
      errors.push(`${field} must be a non-empty string of at most 120 characters.`)
    }
  }
  if (
    typeof input?.weightKg !== 'number' ||
    !Number.isFinite(input.weightKg) ||
    input.weightKg <= 0 ||
    input.weightKg > 500
  ) {
    errors.push('weightKg must be greater than 0 and no more than 500.')
  }
  if (
    !Number.isSafeInteger(input?.packageCount) ||
    input.packageCount < 1 ||
    input.packageCount > 1000
  ) {
    errors.push('packageCount must be an integer between 1 and 1000.')
  }
  const dimensions = input?.dimensions
  for (const field of ['lengthCm', 'widthCm', 'heightCm']) {
    if (
      typeof dimensions?.[field] !== 'number' ||
      !Number.isFinite(dimensions[field]) ||
      dimensions[field] <= 0 ||
      dimensions[field] > 300
    ) {
      errors.push(`dimensions.${field} must be greater than 0 and no more than 300.`)
    }
  }
  if (errors.length) {
    const error = new Error('Shipment details are invalid.')
    error.status = 400
    error.details = errors
    throw error
  }
}

export function calculateRates(input) {
  validateShipment(input)
  const { lengthCm, widthCm, heightCm } = input.dimensions
  const volumetricWeightKg = (lengthCm * widthCm * heightCm) / 5000
  const chargeableWeightKg = Math.max(input.weightKg, volumetricWeightKg)
  const routeFactor =
    input.origin.trim().toLowerCase() === input.destination.trim().toLowerCase()
      ? 0.85
      : input.origin.trim()[0].toLowerCase() === input.destination.trim()[0].toLowerCase()
        ? 1
        : 1.2

  return carrierProfiles
    .filter((carrier) => chargeableWeightKg <= carrier.maximumWeightKg)
    .map((carrier) => {
      const amount =
        (carrier.basePrice +
          chargeableWeightKg * carrier.pricePerKg +
          volumetricWeightKg * carrier.volumetricFactor) *
        routeFactor
      const quoteKey = [
        carrier.code,
        input.origin.trim().toLowerCase(),
        input.destination.trim().toLowerCase(),
        input.weightKg,
        input.packageCount,
        lengthCm,
        widthCm,
        heightCm,
      ].join(':')
      return {
        rateId: `RATE-${createHash('sha256').update(quoteKey).digest('hex').slice(0, 16)}`,
        carrierCode: carrier.code,
        carrierName: carrier.name,
        serviceName: carrier.serviceName,
        price: Number(amount.toFixed(2)),
        currency: 'USD',
        estimatedDeliveryDays: carrier.deliveryDays,
      }
    })
    .sort((left, right) => left.price - right.price)
}

export function createMockLabel(input) {
  if (
    typeof input?.orderNumber !== 'string' ||
    !/^SH-[\d]{4}-[A-Z\d]{8}$/.test(input.orderNumber)
  ) {
    const error = new Error('orderNumber is invalid.')
    error.status = 400
    throw error
  }
  const selectedRate = calculateRates(input).find(
    (rate) => rate.rateId === input.rateId,
  )
  if (!selectedRate) {
    const error = new Error('The selected carrier rate is no longer available.')
    error.status = 409
    throw error
  }
  const clientOrderId =
    typeof input.clientOrderId === 'string' && input.clientOrderId.length <= 128
      ? input.clientOrderId
      : input.orderNumber
  const labelKey = `${clientOrderId}:${input.orderNumber}:${input.rateId}`
  const suffix = createHash('sha256').update(labelKey).digest('hex').slice(0, 20).toUpperCase()
  return {
    carrierCode: selectedRate.carrierCode,
    carrierName: selectedRate.carrierName,
    serviceName: selectedRate.serviceName,
    rateId: selectedRate.rateId,
    trackingNumber: `TRK-${suffix}`,
    labelReference: `LBL-${suffix}`,
    createdAt: new Date().toISOString(),
  }
}
