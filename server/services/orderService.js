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
