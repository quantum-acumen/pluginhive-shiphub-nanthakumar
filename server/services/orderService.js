import { createHash } from 'node:crypto'
import mongoose from 'mongoose'
import { HttpError, notFound } from '../errors.js'
import { orderRepository } from '../repositories/orderRepository.js'
import { validateIdempotencyKey, validateOrderInput, validateOrderStatusInput } from '../utils/validations.js';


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
    sellerId: order.sellerId,
    selectedRate: order.selectedRate
      ? {
          ...order.selectedRate,
          selectedAt: order.selectedRate.selectedAt
            ? new Date(order.selectedRate.selectedAt).toISOString()
            : null,
        }
      : null,
    createdAt: new Date(order.createdAt).toISOString(),
  }
}

function requestHash(order) {
  return createHash('sha256').update(JSON.stringify(order)).digest('hex')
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

export async function listOrders(query, repository = orderRepository, sellerId) {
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
    sellerId,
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

export async function getOrder(id, repository = orderRepository, sellerId) {
  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
  }
  const order = await repository.findById(id, sellerId)
  if (!order) throw notFound('Order')
  return toOrderResponse(order)
}



export async function updateOrderStatus(
  id,
  input,
  repository = orderRepository,
  sellerId,
) {
  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
  }
  const status = validateOrderStatusInput(input)
  const current = await repository.findById(id, sellerId)
  if (!current) throw notFound('Order')
  if (current.status === status) return toOrderResponse(current)

  const transitions = {
    Pending: ['In Transit', 'Cancelled'],
    'In Transit': ['Delivered', 'Cancelled'],
    Delivered: [],
    Cancelled: [],
  }
  if (!transitions[current.status]?.includes(status)) {
    throw new HttpError(
      409,
      'INVALID_ORDER_TRANSITION',
      `Order cannot transition from ${current.status} to ${status}.`,
    )
  }

  const order = await repository.updateStatus(
    id,
    status,
    sellerId,
    current.status,
  )
  if (!order) {
    const latest = await repository.findById(id, sellerId)
    if (!latest) throw notFound('Order')
    if (latest.status === status) return toOrderResponse(latest)
    throw new HttpError(
      409,
      'INVALID_ORDER_TRANSITION',
      `Order status changed before the requested transition could be applied.`,
    )
  }
  return toOrderResponse(order)
}

export async function selectOrderRate(
  id,
  selectedRate,
  sellerId,
  repository = orderRepository,
) {
  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
  }
  const order = await repository.selectRate(id, sellerId, selectedRate)
  if (!order) {
    const existing = await repository.findById(id, sellerId)
    if (!existing) throw notFound('Order')
    throw new HttpError(
      409,
      'ORDER_NOT_RATEABLE',
      'Carrier rates can only be selected for pending orders.',
    )
  }
  return toOrderResponse(order)
}

export async function createOrder(
  input,
  idempotencyKey,
  repository = orderRepository,
  sellerId,
) {
  const data = validateOrderInput(input)
  validateIdempotencyKey(idempotencyKey)
  const hash = requestHash(data)

  if (idempotencyKey) {
    const existing = await repository.findByIdempotencyKey(idempotencyKey, sellerId)
    if (existing) return replayResult(existing, hash)
  }

  try {
    const order = await repository.create({
      ...data,
      ...(sellerId ? { sellerId } : {}),
      ...(idempotencyKey
        ? { idempotencyKey, requestHash: hash }
        : {}),
    })
    return { order: toOrderResponse(order), replayed: false }
  } catch (error) {
    if (error?.code === 11000 && idempotencyKey) {
      const existing = await repository.findByIdempotencyKey(idempotencyKey, sellerId)
      if (existing) return replayResult(existing, hash)
    }
    throw error
  }
}
