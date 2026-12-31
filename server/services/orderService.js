import { requireDomesticShipment } from './shipmentDetails.js'
import { sellerProductSnapshot } from './productService.js'
import mongoose from 'mongoose'
import { randomUUID } from 'node:crypto'
import { logger } from '../logger.js'
import { recordOrderCreated } from '../../observability/metrics.js'
import { duplicateImportRow, HttpError, notFound } from '../errors.js'
import { orderRepository } from '../repositories/orderRepository.js'
import { parseOrderListQuery, parseOrderSearchQuery, validateIdempotencyKey, validateOrderInput, validateOrderStatusInput } from '../utils/validations.js'
import { legacyNumericSellerIdPattern, sellerIdPattern } from '../utils/regex.js';
import { replayResult, requestHash, toOrderResponse } from '../utils/commons.js';

function labelEditConflict() {
  return new HttpError(
    409,
    'ORDER_LABEL_ALREADY_GENERATED',
    'This order cannot be edited because the shipping label has already been generated.',
  )
}


export async function listOrders(query, repository = orderRepository, sellerId) {
  const { page, pageSize, customerName, shipmentType } = parseOrderListQuery(query)

  const { orders, totalRecords } = await repository.listPage(
    (page - 1) * pageSize,
    pageSize,
    customerName,
    sellerId,
    ...(shipmentType ? [shipmentType] : []),
  )
  return {
    data: orders.map((order) => toOrderResponse(order, { includeShipmentDetails: false })),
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
  const order = await repository.findById(id, sellerId, { includeLabel: true })
  if (!order) throw notFound('Order')
  return toOrderResponse(order)
}

export async function getOrderForLabel(id, sellerId, repository = orderRepository) {
  const order = await repository.findById(id, sellerId)
  if (!order) throw notFound('Order')
  return { order: toOrderResponse(order), generatedLabel: order.generatedLabel }
}

export async function saveGeneratedLabel(order, generatedLabel, repository = orderRepository, token) {
  const saved = await repository.saveGeneratedLabel(order, generatedLabel, token)
  if (saved) return saved.generatedLabel
  const latest = await repository.findById(order.id, order.sellerId)
  if (!latest) throw notFound('Order')
  if (latest.generatedLabel) return latest.generatedLabel
  throw new HttpError(409, 'ORDER_CHANGED_DURING_LABEL', 'The order changed during label generation. Refresh the order and try again.')
}

export function discardGeneratedLabel(orderId, shipmentId, repository = orderRepository) {
  return repository.discardGeneratedLabel(orderId, shipmentId)
}

export async function reserveLabel(order, repository = orderRepository) {
  const token = randomUUID()
  const startedAt = new Date()
  const staleBefore = new Date(startedAt.getTime() - 120_000)
  if (!(await repository.reserveLabel(order, token, startedAt, staleBefore))) {
    throw new HttpError(409, 'LABEL_REQUEST_CONFLICT', 'The order changed or a label is being generated. Refresh the order and try again.')
  }
  return token
}

export function releaseLabel(id, token, repository = orderRepository) {
  return repository.releaseLabel(id, token)
}

// Cancellation Step 03 -> Require an Admin, replay an existing cancellation, and check Pending status and label restrictions.
export async function cancelOrder(id, auth, repository = orderRepository) {
  if (auth?.role !== 'admin' || !auth.userId) {
    throw new HttpError(403, 'FORBIDDEN', 'Admin access is required.')
  }
  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
  }
  const cancellationConflict = (order) => {
    if (order.generatedLabel || order.shippingLabelGenerated) {
      return new HttpError(409, 'CARRIER_VOID_UNSUPPORTED', 'This order has a shipping label. Carrier label voiding is unavailable.')
    }
    if (order.labelRequest?.token) {
      return new HttpError(409, 'LABEL_REQUEST_IN_PROGRESS', 'Complete or retry the shipping label request before cancelling this order.')
    }
    return new HttpError(409, 'ORDER_NOT_CANCELLABLE', 'Only pending orders without shipping labels can be cancelled.')
  }
  const current = await repository.findById(id, undefined, { includeLabel: true })
  if (!current) throw notFound('Order')
  if (current.status === 'Cancelled') return toOrderResponse(current)
  if (current.status !== 'Pending' || current.generatedLabel || current.shippingLabelGenerated || current.labelRequest?.token) {
    throw cancellationConflict(current)
  }
  const cancellation = { cancelledAt: new Date(), cancelledBy: auth.userId, previousStatus: current.status }
  // Cancellation Step 04 -> Conditionally persist Cancelled status and actor together with the dashboard event.
  const cancelled = await repository.cancelBeforeLabel(id, cancellation, ...(process.env.OUTBOUND_WEBHOOK_KEY ? [current.sellerId] : []))
  if (!cancelled) {
    const latest = await repository.findById(id, undefined, { includeLabel: true })
    if (!latest) throw notFound('Order')
    if (latest.status === 'Cancelled') return toOrderResponse(latest)
    throw cancellationConflict(latest)
  }
  logger.info('Admin cancelled order', { orderId: id, ...cancellation })
  return toOrderResponse(cancelled)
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
  expectedOrder,
) {
  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
  }
  // Rate Selection Step 05 -> Save the quote conditionally against the expected order and report a conflict if eligibility changed.
  const order = await repository.selectRate(id, sellerId, selectedRate, expectedOrder)
  if (!order) {
    const existing = await repository.findById(id, sellerId)
    if (!existing) throw notFound('Order')
    throw new HttpError(
      409,
      'ORDER_NOT_RATEABLE',
      'Carrier rates can only be selected for pending orders with unchanged shipment details.',
    )
  }
  return toOrderResponse(order)
}

export async function createOrder(
  input,
  idempotencyKey,
  repository = orderRepository,
  sellerId,
  metadata,
  locations,
) {
  // Order Step 09 -> Validate and normalize the create fields, then validate the optional key.
  const data = validateOrderInput(input)
  validateIdempotencyKey(idempotencyKey)
  if (!metadata && /^(bulk|integration)\./i.test(idempotencyKey ?? '')) {
    throw new HttpError(400, 'INVALID_IDEMPOTENCY_KEY', 'This idempotency key has a reserved prefix.')
  }
  // Order Step 10 -> Fingerprint the normalized draft and effective seller so changed intent is detectable on retry.
  // Preserve fingerprints created by earlier versions for structured domestic orders.
  const fingerprint = data.shipmentType ? { ...data, customs: null } : data
  const { importRowHash, ...orderMetadata } = metadata ?? {}
  const intent = { ...fingerprint, ...orderMetadata, sellerId: sellerId ?? null }
  const intentHash = idempotencyKey ? requestHash(intent) : undefined
  const legacyHash = (product) => requestHash({ ...fingerprint, ...product, ...orderMetadata, sellerId: sellerId ?? null })
  const replay = async (existing) => {
    if (existing.requestIntentHash) return replayResult(existing, intentHash, sellerId)
    const snapshot = data.productId ? { productName: existing.productName, productCategory: existing.productCategory } : {}
    const savedHash = legacyHash(snapshot)
    if (!data.productId || existing.sellerId !== sellerId || existing.requestHash === savedHash) {
      return replayResult(existing, savedHash, sellerId)
    }
    // Older orders may have been edited since their original product snapshot was hashed.
    let currentProduct
    try { currentProduct = await sellerProductSnapshot(data.productId, sellerId) } catch (error) {
      if (error.code !== 'PRODUCT_NOT_PERMITTED') throw error
    }
    return replayResult(existing, currentProduct ? legacyHash(currentProduct) : savedHash, sellerId)
  }
  if (idempotencyKey) {
    // Order Step 11 -> Look for a live order in the seller's key scope before inserting.
    const existing = await repository.findByIdempotencyKey(idempotencyKey, sellerId)
    if (existing) return replay(existing)
  }
  await locations?.validateShipment(data, { allowDraft: true })
  const product = await sellerProductSnapshot(data.productId, sellerId)
  const hash = legacyHash(product)
  if (importRowHash && await repository.findLegacyImportedRow(hash, sellerId)) throw duplicateImportRow()

  try {
    // Order Step 13 -> On a miss, insert the order, hash and key together. Omitting the key opts out of duplicate protection.
    const order = await repository.create({
      ...data,
      ...product,
      ...metadata,
      ...(sellerId ? { sellerId } : {}),
      ...(idempotencyKey
        ? { idempotencyKey, idempotencySellerId: sellerId, requestHash: hash, requestIntentHash: intentHash }
        : {}),
    })
    // Order Step 15 -> Count only a successful insert. The stored order is the replay result.
    recordOrderCreated()
    return { order: toOrderResponse(order), replayed: false }
  } catch (error) {
    // Order Step 14R -> A concurrent insert may win the unique key. Read the winner and apply the same replay check.
    if (error?.code === 11000 && idempotencyKey) {
      const existing = await repository.findByIdempotencyKey(idempotencyKey, sellerId)
      if (existing) return replay(existing)
      if (importRowHash && error.keyPattern?.importRowHash) throw duplicateImportRow()
      if (error.keyPattern?.idempotencyKey && Object.keys(error.keyPattern).length === 1) {
        throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'This idempotency key is unavailable.')
      }
    }
    if (error?.code === 11000 && metadata?.integration && error.keyPattern?.['integration.externalOrderId']) {
      throw new HttpError(409, 'EXTERNAL_ORDER_EXISTS', 'This external order already exists for this seller, platform, and store.')
    }
    // Order Failure -> Propagate an unresolved write error. A same-key retry can discover a write that already committed.
    throw error
  }
}

export async function updateOrder(id, input, repository = orderRepository, sellerId, locations) {
  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
  }
  const current = await repository.findById(id, sellerId, { includeLabel: true })
  if (!current) throw notFound('Order')
  if (current.generatedLabel || current.shippingLabelGenerated) throw labelEditConflict()
  if (current.status !== 'Pending') {
    throw new HttpError(
      409,
      'ORDER_NOT_EDITABLE',
      'Only pending orders can be edited.',
    )
  }
  // Order Update Step 04 -> Validate the replacement fields and conditionally update the same editable Pending order in MongoDB.
  requireDomesticShipment(current)
  const changes = validateOrderInput(input)
  if (current.shipmentType && !changes.shipmentType) {
    throw new HttpError(400, 'SHIPMENT_DETAILS_REQUIRED', 'Keep the sender, receiver, product and package details when editing this order.')
  }
  await locations?.validateShipment(changes, { allowDraft: true })
  Object.assign(changes, await sellerProductSnapshot(changes.productId, current.sellerId))
  const updated = await repository.updateDetails(id, changes, current.sellerId ?? sellerId, current)
  if (!updated) {
    const latest = await repository.findById(id, sellerId, { includeLabel: true })
    if (!latest) throw notFound('Order')
    if (latest.generatedLabel || latest.shippingLabelGenerated) throw labelEditConflict()
    throw new HttpError(409, 'ORDER_NOT_EDITABLE', 'The order changed before it could be edited.')
  }
  return toOrderResponse(updated)
}

export async function assignOrder(id, sellerId, repository = orderRepository, productId) {
  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
  }
  if (
    typeof sellerId !== 'string' ||
    (!sellerIdPattern.test(sellerId) && !legacyNumericSellerIdPattern.test(sellerId))
  ) {
    throw new HttpError(400, 'INVALID_SELLER_ID', 'Seller ID must be a UUID or positive integer.')
  }
  const current = await repository.findById(id)
  if (!current) throw notFound('Order')
  if (current.integration?.externalOrderId && current.sellerId !== sellerId) {
    throw new HttpError(409, 'EXTERNAL_ORDER_NOT_ASSIGNABLE', 'An external order belongs to its original seller.')
  }
  if (current.status !== 'Pending' || current.selectedRate) {
    throw new HttpError(
      409,
      'ORDER_NOT_ASSIGNABLE',
      'Only pending orders without a selected carrier rate can be reassigned.',
    )
  }
  let product
  if (current.productId) {
    if (current.sellerId === sellerId) return toOrderResponse(current)
    if (typeof productId !== 'string' || !mongoose.isObjectIdOrHexString(productId)) {
      throw new HttpError(400, 'PRODUCT_REQUIRED', 'Select a replacement product from the receiving seller’s catalog.')
    }
    // Order Assignment Step 01 -> Check the replacement product before transferring the order to the new seller.
    const snapshot = await sellerProductSnapshot(productId, sellerId)
    if (snapshot.productName !== current.productName || snapshot.productCategory !== current.productCategory) {
      throw new HttpError(409, 'PRODUCT_REASSIGNMENT_MISMATCH', 'Select the same product name and category from the receiving seller’s catalog.')
    }
    product = { productId: productId.toLowerCase(), expectedProductId: current.productId }
  }
  const updated = await repository.assignSeller(id, sellerId, ...(product ? [product] : []))
  if (!updated) {
    const latest = await repository.findById(id)
    if (!latest) throw notFound('Order')
    throw new HttpError(409, 'ORDER_NOT_ASSIGNABLE', 'The order changed before it could be reassigned.')
  }
  return toOrderResponse(updated)
}

export async function deleteOrder(id, repository = orderRepository) {
  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
  }
  const current = await repository.findById(id)
  if (!current) throw notFound('Order')
  if (current.status !== 'Pending' || current.selectedRate) {
    throw new HttpError(
      409,
      'ORDER_NOT_DELETABLE',
      'Only pending orders without a selected carrier rate can be deleted.',
    )
  }
  const deleted = await repository.deleteById(id)
  if (!deleted) {
    const latest = await repository.findById(id)
    if (!latest) throw notFound('Order')
    throw new HttpError(409, 'ORDER_NOT_DELETABLE', 'The order changed before it could be deleted.')
  }
}

export async function searchOrders(query, auth, { repository = orderRepository, searchIndex } = {}) {
  if (auth?.role !== 'admin' && !(auth?.role === 'seller' && auth.sellerId)) {
    throw new HttpError(403, 'FORBIDDEN', 'Order search requires an admin or seller account.')
  }
  const filters = parseOrderSearchQuery(query)
  // Order Filter Step 03 -> Replace any seller filter with the authenticated seller scope.
  if (auth.role === 'seller') filters.sellerId = auth.sellerId
  let rankedIds
  if (filters.text && searchIndex) {
    try {
      rankedIds = await searchIndex.search(filters.text, filters.sellerId)
    } catch (error) {
      logger.warn('OpenSearch query failed', { code: error.status ?? error.name })
      throw new HttpError(503, 'ORDER_SEARCH_UNAVAILABLE', 'Free-text order search is unavailable.')
    }
  }
  const { data, pagination } = await repository.searchOrders(filters, filters.page, filters.limit, rankedIds)
  return {
    data: data.map((order) => ({
      ...toOrderResponse(order, { includeShipmentDetails: false }),
      ...(order.shipmentStatus ? { shipmentStatus: order.shipmentStatus, carrierName: order.carrierName, trackingNumber: order.trackingNumber } : {}),
    })),
    pagination,
  }
}
