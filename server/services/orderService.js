import { createHash } from 'node:crypto'
import mongoose from 'mongoose'
import { HttpError, notFound } from '../errors.js'
import { orderRepository } from '../repositories/orderRepository.js'

const stringFields = ['customerName', 'origin', 'destination'];

const orderFields = new Set([
  ...stringFields,
  'shipmentDate',
  'estimatedDelivery',
  'packageCount',
  'weightKg',
]);
const orderStatuses = new Set(['Pending', 'In Transit', 'Delivered']);

function isValidDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value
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
    input.weightKg <= 0
  ) {
    errors.push('weightKg must be a positive number.')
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

function toOrderResponse(order) {
  return {
    id: String(order._id ?? order.id),
    orderNumber: order.orderNumber,
    customerName: order.customerName,
    origin: order.origin,
    destination: order.destination,
    status: order.status,
    shipmentDate: new Date(order.shipmentDate).toISOString().slice(0, 10),
    estimatedDelivery: new Date(order.estimatedDelivery).toISOString().slice(0, 10),
    packageCount: order.packageCount,
    weightKg: order.weightKg,
    createdAt: new Date(order.createdAt).toISOString(),
  }
}

function requestHash(order) {
  return createHash('sha256').update(JSON.stringify(order)).digest('hex')
}

function validateIdempotencyKey(key) {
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

function replayResult(order, hash) {
  if (order.requestHash !== hash) {
    throw new HttpError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This idempotency key was already used with different order details.',
    )
  }
  return { order: toOrderResponse(order), replayed: true }
}

export async function listOrders(query, repository = orderRepository) {
  const page = query.page === undefined ? 1 : Number(query.page)
  const pageSize = query.pageSize === undefined ? 10 : Number(query.pageSize)
  let customerName = ''
  if (!Number.isInteger(page) || page < 1) {
    throw new HttpError(400, 'INVALID_PAGINATION', 'page must be a positive integer.')
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new HttpError(
      400,
      'INVALID_PAGINATION',
      'pageSize must be an integer between 1 and 100.',
    )
  }
  if (query.customerName !== undefined) {
    if (typeof query.customerName !== 'string' || query.customerName.length > 120) {
      throw new HttpError(
        400,
        'INVALID_SEARCH',
        'customerName search must be a string of at most 120 characters.',
      )
    }
    customerName = query.customerName.trim()
  }

  const { orders, totalRecords } = await repository.listPage(
    (page - 1) * pageSize,
    pageSize,
    customerName,
  )
  return {
    data: orders.map(toOrderResponse),
    pagination: {
      page,
      pageSize,
      totalRecords,
      totalPages: Math.ceil(totalRecords / pageSize),
    },
  }
}

export async function getOrder(id, repository = orderRepository) {
  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
  }
  const order = await repository.findById(id)
  if (!order) throw notFound('Order')
  return toOrderResponse(order)
}

function validateOrderStatusInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.')
  }

  const errors = []
  const unknownFields = Object.keys(input).filter((field) => field !== 'status')
  if (unknownFields.length) {
    errors.push(`Unsupported fields: ${unknownFields.join(', ')}.`)
  }
  if (!orderStatuses.has(input.status)) {
    errors.push('status must be Pending, In Transit, or Delivered.')
  }
  if (errors.length) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Order status is invalid.', errors)
  }
  return input.status
}

export async function updateOrderStatus(
  id,
  input,
  repository = orderRepository,
) {
  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
  }
  const status = validateOrderStatusInput(input)
  const order = await repository.updateStatus(id, status)
  if (!order) throw notFound('Order')
  return toOrderResponse(order)
}

export async function createOrder(
  input,
  idempotencyKey,
  repository = orderRepository,
) {
  const data = validateOrderInput(input)
  validateIdempotencyKey(idempotencyKey)
  const hash = requestHash(data)

  if (idempotencyKey) {
    const existing = await repository.findByIdempotencyKey(idempotencyKey)
    if (existing) return replayResult(existing, hash)
  }

  try {
    const order = await repository.create({
      ...data,
      ...(idempotencyKey
        ? { idempotencyKey, requestHash: hash }
        : {}),
    })
    return { order: toOrderResponse(order), replayed: false }
  } catch (error) {
    if (error?.code === 11000 && idempotencyKey) {
      const existing = await repository.findByIdempotencyKey(idempotencyKey)
      if (existing) return replayResult(existing, hash)
    }
    throw error
  }
}
