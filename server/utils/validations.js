import isValidDate from "./commons.js";
import { HttpError } from '../errors.js'

const stringFields = ['customerName', 'origin', 'destination'];

const orderFields = new Set([
  ...stringFields,
  'shipmentDate',
  'estimatedDelivery',
  'packageCount',
  'weightKg',
]);

const orderStatuses = new Set(['Pending', 'In Transit', 'Delivered', 'Cancelled']);


export  function validateOrderStatusInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.')
  }

  const errors = []
  const unknownFields = Object.keys(input).filter((field) => field !== 'status')
  if (unknownFields.length) {
    errors.push(`Unsupported fields: ${unknownFields.join(', ')}.`)
  }
  if (!orderStatuses.has(input.status)) {
    errors.push('status must be Pending, In Transit, Delivered, or Cancelled.')
  }
  if (errors.length) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Order status is invalid.', errors)
  }
  return input.status
}



export function validateIdempotencyKey(key) {
  if (key === undefined) return
  if (
    typeof key !== 'string' ||
    key.length < 1 ||
    key.length > 128 ||
    !/^[\w.-]+$/.test(key)
  ) {
    throw new HttpError(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key must be 1-128 letters, numbers, dots, underscores or hyphens.',
    )
  }
}



export function validateOrderInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.')
  }

  const errors = []
  const unknownFields = Object.keys(input).filter((field) => !orderFields.has(field))
  if (unknownFields.length) {
    errors.push(`Unsupported fields: ${unknownFields.join(', ')}.`)
  }

  for (const field of stringFields) {
    if (typeof input[field] !== 'string' || !input[field].trim()) {
      errors.push(`${field} is required and must be a non-empty string.`)
    } else if (input[field].trim().length > 120) {
      errors.push(`${field} must be 120 characters or fewer.`)
    }
  }

  for (const field of ['shipmentDate', 'estimatedDelivery']) {
    if (!isValidDate(input[field])) {
      errors.push(`${field} must be a valid date in YYYY-MM-DD format.`)
    }
  }

  if (!Number.isSafeInteger(input.packageCount) || input.packageCount < 1) {
    errors.push('packageCount must be a positive integer.')
  }
  if (
    typeof input.weightKg !== 'number' ||
    !Number.isFinite(input.weightKg) ||
    input.weightKg < 0.01
  ) {
    errors.push('weightKg must be at least 0.01.')
  }
  if (
    isValidDate(input.shipmentDate) &&
    isValidDate(input.estimatedDelivery) &&
    input.estimatedDelivery < input.shipmentDate
  ) {
    errors.push('estimatedDelivery cannot be before shipmentDate.')
  }

  if (errors.length) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Order details are invalid.', errors)
  }

  return {
    customerName: input.customerName.trim(),
    origin: input.origin.trim(),
    destination: input.destination.trim(),
    shipmentDate: new Date(`${input.shipmentDate}T00:00:00.000Z`),
    estimatedDelivery: new Date(`${input.estimatedDelivery}T00:00:00.000Z`),
    packageCount: input.packageCount,
    weightKg: input.weightKg,
  }
}