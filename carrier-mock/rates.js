import { createHash } from 'node:crypto'
export function isCarrierCode(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,29}$/.test(value)
}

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

export function createMockLabel(input) {
  if (
    typeof input?.orderNumber !== 'string' ||
    !/^SH-[\d]{4}-[A-Z\d]{8}$/.test(input.orderNumber)
  ) {
    const error = new Error('orderNumber is invalid.')
    error.status = 400
    throw error
  }
  validateShipment(input)
  const { carrierCode, carrierName, serviceName } = input.configuredService ?? {}
  if (!isCarrierCode(carrierCode) ||
      ![carrierName, serviceName].every((value) => typeof value === 'string' && value.trim() && value.length <= 120) ||
      typeof input.rateId !== 'string' || !/^RATE-[a-f\d]{16}$/i.test(input.rateId)) {
    const error = new Error('A confirmed carrier service and rate ID are required.')
    error.status = 400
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
    carrierCode,
    carrierName,
    serviceName,
    rateId: input.rateId,
    trackingNumber: `TRK-${suffix}`,
    labelReference: `LBL-${suffix}`,
    createdAt: new Date().toISOString(),
  }
}
