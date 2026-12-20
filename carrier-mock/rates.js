import { createHash } from 'node:crypto'
import { carrierProfiles } from './rateCards.js'

export { carrierProfiles }

export function validateShipment(input) {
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
        ...(input.shipmentType ? [input.shipmentType, input.senderCountryCode, input.receiverCountryCode] : []),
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
        currency: carrier.currency,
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
  let selectedRate
  if (input.configuredService !== undefined) {
    // The API-key-protected mock receives the confirmed service from ShipHub's stored quote.
    validateShipment(input)
    const { carrierCode, serviceName } = input.configuredService ?? {}
    const carrier = carrierProfiles.find(({ code }) => code === carrierCode)
    if (carrier && typeof serviceName === 'string' && serviceName.trim() && serviceName.length <= 120 &&
        typeof input.rateId === 'string' && /^RATE-[a-f\d]{16}$/i.test(input.rateId)) {
      selectedRate = { carrierCode, carrierName: carrier.name, serviceName, rateId: input.rateId }
    }
  } else {
    selectedRate = calculateRates(input).find((rate) => rate.rateId === input.rateId)
  }
  if (!selectedRate) {
    const error = new Error('The selected carrier rate is no longer available.')
    error.status = 409
    throw error
  }
  const clientOrderId =
    typeof input.clientOrderId === 'string' && input.clientOrderId.length <= 128
      ? input.clientOrderId
      : input.orderNumber
  // Label Generation Step 05.2 -> Use one stable label identity per structured order across carrier retries.
  const labelKey = input.shipmentType
    ? `${clientOrderId}:${input.orderNumber}`
    : `${clientOrderId}:${input.orderNumber}:${input.rateId}`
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
