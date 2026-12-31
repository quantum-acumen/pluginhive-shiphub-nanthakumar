import { isDeepStrictEqual } from 'node:util'
import { Types } from 'mongoose'
import { Order } from '../models/Order.js'
import { OrderStatusView } from '../models/OrderStatusView.js'
import { Shipment } from '../models/Shipment.js'
import { webhookEvent } from '../db/webhookOutbox.js'
import { escapeRegex } from '../utils/regex.js'
import { dashboardEvent, withDashboardEvent } from '../db/dashboardEvents.js'
import { findImportSeller } from '../db/orderIdempotency.js'

const liveOrder = { dashboardDeleted: { $ne: true } }
const searchSorts = {
  shipmentNewest: { shipmentDate: -1, _id: -1 },
  shipmentOldest: { shipmentDate: 1, _id: 1 },
  createdNewest: { createdAt: -1, _id: -1 },
  createdOldest: { createdAt: 1, _id: 1 },
}

function orderTextPattern(text) {
  const literal = escapeRegex(text)
  const characters = [...text]
  if (characters.length < 4 || characters.length > 32 || !/^[\p{L}\p{M}\p{N}]+$/u.test(text)) {
    return literal
  }

  const wordCharacter = '[\\p{L}\\p{M}\\p{N}]'
  const edits = [text + wordCharacter]
  for (const [index, character] of characters.entries()) {
    const prefix = characters.slice(0, index).join('')
    const suffix = characters.slice(index + 1).join('')
    edits.push(
      prefix + wordCharacter + character + suffix,
      prefix + suffix,
      prefix + wordCharacter + suffix,
    )
    const next = characters[index + 1]
    if (next && next !== character) edits.push(prefix + next + character + characters.slice(index + 2).join(''))
  }
  // Keep substring matching for exact text and apply typo tolerance to whole words.
  return literal + '|(?<!' + wordCharacter + ')(?:' + edits.join('|') + ')(?!' + wordCharacter + ')'
}

export function orderSearchFilter({ customerName, sellerId, status, shipmentDate, orderId, createdAt, productName, shipmentType, source }, text) {
  const textMatch = text ? { $regex: orderTextPattern(text), $options: 'i' } : undefined
  return {
    ...liveOrder,
    ...(textMatch ? { $or: [{ customerName: textMatch }, { productName: textMatch }] } : {}),
    ...(customerName ? { customerName: { $regex: escapeRegex(customerName), $options: 'i' } } : {}),
    ...(sellerId ? { sellerId } : {}),
    ...(status ? { status } : {}),
    ...(shipmentType ? { shipmentType } : {}),
    ...(source ? { source: source === 'manual' ? { $in: ['manual', null] } : source } : {}),
    ...(shipmentDate ? { shipmentDate } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(productName ? { productName: { $regex: escapeRegex(productName), $options: 'i' } } : {}),
    ...(orderId ? (/^[a-f0-9]{24}$/i.test(orderId)
      ? { _id: new Types.ObjectId(orderId) }
      : { orderNumber: orderId.toUpperCase() }) : {}),
  }
}

export function shipmentSearchPipeline({ carrier, trackingNumber, shipmentStatus, service }, orderFilter) {
  return [
    { $match: {
      ...(carrier ? { carrierCode: carrier } : {}),
      ...(trackingNumber ? { trackingNumber } : {}),
      ...(shipmentStatus ? { status: shipmentStatus } : {}),
      ...(service ? { serviceName: { $regex: escapeRegex(service), $options: 'i' } } : {}),
    } },
    { $lookup: {
      from: Order.collection.name,
      localField: 'orderId',
      foreignField: '_id',
      let: { shipmentSellerId: '$sellerId' },
      pipeline: [
        { $match: { ...orderFilter, $expr: { $eq: ['$sellerId', '$$shipmentSellerId'] } } },
        { $unset: ['generatedLabel', 'requestHash', 'requestIntentHash', 'idempotencyKey', 'idempotencySellerId'] },
        { $set: { shippingLabelGenerated: true } },
      ],
      as: 'order',
    } },
    { $unwind: '$order' },
    { $replaceWith: { $mergeObjects: ['$order', { shipmentStatus: '$status', carrierName: '$carrierName', trackingNumber: '$trackingNumber' }] } },
  ]
}

function rateInputs(order) {
  const { origin, destination, packageCount, weightKg, productCategory } = order
  return { origin, destination, packageCount, weightKg, productCategory: productCategory ?? null,
    shipmentType: order.shipmentType ?? null, senderAddress: order.senderAddress ?? null, receiverAddress: order.receiverAddress ?? null,
    dimensions: order.dimensions ?? null, productId: order.productId ?? null,
    productQuantity: order.productQuantity ?? null }
}

function labelInputs(order) {
  return {
    ...rateInputs(order),
    customerName: order.customerName,
    shipmentDate: new Date(order.shipmentDate),
    estimatedDelivery: new Date(order.estimatedDelivery),
    'selectedRate.rateId': order.selectedRate.rateId,
  }
}

export const orderRepository = {
  listPage: async (skip, limit, customerName, sellerId, shipmentType) => {
    const filter = {
      ...liveOrder,
      ...(shipmentType ? { shipmentType } : {}),
      ...(customerName
        ? { customerName: { $regex: escapeRegex(customerName), $options: 'i' } }
        : {}),
      ...(sellerId ? { sellerId } : {}),
    }
    const [orders, totalRecords] = await Promise.all([
      Order.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
      Order.countDocuments(filter),
    ])
    return { orders, totalRecords }
  },
  findById: async (id, sellerId, { includeLabel = false } = {}) => {
    const order = await Order.findOne({ _id: id, ...liveOrder, ...(sellerId ? { sellerId } : {}) }).lean()
    if (includeLabel && order && !order.generatedLabel) {
      order.shippingLabelGenerated = Boolean(await Shipment.exists({ orderId: id }))
    }
    return order
  },
  updateStatus: (id, status, sellerId, previousStatus) =>
    Order.findOneAndUpdate(
      {
        _id: id,
        ...liveOrder,
        ...(sellerId ? { sellerId } : {}),
        ...(previousStatus ? { status: previousStatus } : {}),
        'labelRequest.token': { $exists: false },
      },
      withDashboardEvent('OrderStatusChanged', { $set: { status } }),
      { new: true, runValidators: true },
    ).lean(),
  cancelBeforeLabel: (id, cancellation, sellerId) =>
    Order.findOneAndUpdate(
      { _id: id, ...liveOrder, status: 'Pending', generatedLabel: { $exists: false }, 'labelRequest.token': { $exists: false } },
      withDashboardEvent('OrderStatusChanged', {
        $set: { status: 'Cancelled', cancellation },
        ...(process.env.OUTBOUND_WEBHOOK_KEY && sellerId ? {
          $push: { webhookOutbox: webhookEvent('shipment.cancelled', sellerId, 'Cancelled') },
        } : {}),
      }),
      { returnDocument: 'after', runValidators: true },
    ).lean(),
  reserveLabel: (order, token, startedAt, staleBefore) =>
    Order.findOneAndUpdate(
      {
        _id: order.id,
        ...liveOrder,
        sellerId: order.sellerId,
        status: 'Pending',
        ...labelInputs(order),
        generatedLabel: { $exists: false },
        $or: [
          { 'labelRequest.token': { $exists: false } },
          { 'labelRequest.startedAt': { $lte: staleBefore } },
        ],
      },
      { $set: { labelRequest: { token, startedAt } } },
    ).lean(),
  releaseLabel: (id, token) =>
    Order.updateOne({ _id: id, 'labelRequest.token': token }, { $unset: { labelRequest: 1 } }),
  selectRate: (id, sellerId, selectedRate, expectedOrder) =>
    Order.findOneAndUpdate(
      {
        _id: id, ...liveOrder, ...(sellerId ? { sellerId } : {}), status: 'Pending',
        generatedLabel: { $exists: false }, 'labelRequest.token': { $exists: false },
        ...(expectedOrder ? rateInputs(expectedOrder) : {}),
      },
      { selectedRate },
      { new: true, runValidators: true },
    ).lean(),
  findByIdempotencyKey: (key, sellerId) => {
    if (!sellerId) return null
    return Order.findOne({
      idempotencyKey: { $eq: key, $type: 'string' },
      ...liveOrder,
      $or: [
        { idempotencySellerId: sellerId },
        // Older workers can still write unscoped documents during a rolling upgrade.
        { idempotencySellerId: { $exists: false }, sellerId },
      ],
    })
      .select('+requestHash +requestIntentHash +idempotencyKey')
      .lean()
  },
  findImportedRowHashes: (hashes, sellerId) => Order.distinct('importRowHash', {
    idempotencySellerId: sellerId, importRowHash: { $in: hashes, $type: 'string' },
  }),
  findLegacyImportedRow: (hash, sellerId) => Order.exists({
    source: 'import', requestHash: { $eq: hash, $type: 'string' }, importRowHash: { $exists: false },
    $or: [{ idempotencySellerId: sellerId }, { idempotencySellerId: { $exists: false }, sellerId }],
  }),
  // Order Step 14 -> One MongoDB insert stores the order and its pending OrderCreated projection revision. Creation uses no SQS publish.
  create: (order) => Order.create({
    ...order, ...dashboardEvent('OrderCreated'), dashboardRevision: 1,
    ...(process.env.OUTBOUND_WEBHOOK_KEY ? { webhookOutbox: [webhookEvent('order.created', order.sellerId, 'Pending')] } : {}),
  }),
  updateDetails: (id, changes, sellerId, expectedOrder) =>
    Order.findOneAndUpdate(
      {
        _id: id, ...liveOrder, ...(sellerId ? { sellerId } : {}), status: 'Pending',
        generatedLabel: { $exists: false },
        'labelRequest.token': { $exists: false },
        ...rateInputs(expectedOrder),
      },
      withDashboardEvent('OrderDetailsChanged', {
        $set: changes,
        ...(Object.entries(rateInputs(expectedOrder)).some(([key, value]) => Object.hasOwn(changes, key) && !isDeepStrictEqual(changes[key], value))
          ? { $unset: { selectedRate: 1 } } : {}),
      }),
      { new: true, runValidators: true },
    ).lean(),
  saveGeneratedLabel: (order, generatedLabel, token) =>
    Order.findOneAndUpdate(
      {
        _id: order.id,
        ...liveOrder,
        sellerId: order.sellerId,
        status: 'Pending',
        ...labelInputs(order),
        generatedLabel: { $exists: false },
        ...(token ? { 'labelRequest.token': token } : {}),
      },
      { $set: { generatedLabel }, $unset: { labelRequest: 1 } },
      { new: true, runValidators: true },
    ).lean(),
  discardGeneratedLabel: (orderId, shipmentId) =>
    Order.updateOne(
      { _id: orderId, 'generatedLabel.shipment.id': shipmentId },
      { $unset: { generatedLabel: 1 } },
    ),
  assignSeller: async (id, sellerId, product) => {
    const eligible = { _id: id, ...liveOrder, status: 'Pending', productId: product?.expectedProductId ?? null, 'selectedRate.rateId': { $exists: false } }
    const order = await Order.findOne(eligible).select('sellerId dashboardRevision +idempotencyKey +idempotencySellerId').lean()
    if (!order) return null
    const legacyScope = order.idempotencyKey && !order.idempotencySellerId
      ? (await findImportSeller(order.idempotencyKey)) ?? order.sellerId
      : undefined

    const revision = order.dashboardRevision ?? 0
    const version = { _id: order._id, dashboardRevision: order.dashboardRevision ?? { $exists: false } }
    // Block the old seller's dashboard row before transferring ownership. Only a newer projection can show it again.
    const fence = { $max: { minimumOrderRevision: revision + 1 }, $set: { ownershipHoldAt: new Date() } }
    try {
      await OrderStatusView.updateOne({ _id: order._id }, fence, { upsert: true })
    } catch (error) {
      if (error.code !== 11000) throw error
      await OrderStatusView.updateOne({ _id: order._id }, fence)
    }

    let assigned
    try {
      assigned = await Order.findOneAndUpdate(
        { ...eligible, ...version },
        withDashboardEvent('OrderAssigned', { $set: {
          sellerId,
          ...(product ? { productId: product.productId } : {}),
          ...(legacyScope ? { idempotencySellerId: legacyScope } : {}),
        } }),
        { returnDocument: 'after', runValidators: true },
      ).lean()
      return assigned
    } finally {
      if (!assigned) {
        // If ownership did not change, queue the current owner at the fenced revision.
        await Order.updateOne({ ...version, ...liveOrder }, withDashboardEvent('OrderDashboardReconciled', {}))
      }
    }
  },
  deleteById: (id) =>
    Order.findOneAndUpdate(
      { _id: id, ...liveOrder, status: 'Pending', 'selectedRate.rateId': { $exists: false } },
      withDashboardEvent('OrderDeleted', {
        $set: { dashboardDeleted: true },
        $unset: { idempotencyKey: 1, idempotencySellerId: 1, requestHash: 1, requestIntentHash: 1, importRowHash: 1 },
      }),
      { returnDocument: 'after' },
    ).lean(),
  searchOrders: async (query, page = 1, limit = 10, rankedIds) => {
    const skip = (page - 1) * limit
    const filter = orderSearchFilter(query, rankedIds ? undefined : query.text)
    const viaShipment = Boolean(query.carrier || query.trackingNumber || query.shipmentStatus || query.service)
    const searchSort = searchSorts[query.sort ?? 'shipmentNewest']
    let data
    let totalRecords
    if (rankedIds) {
      filter.$and = [{ _id: { $in: rankedIds.map((id) => new Types.ObjectId(id)) } }]
      const matched = rankedIds.length === 0 ? [] : await (viaShipment
        ? Shipment.aggregate(shipmentSearchPipeline(query, filter)).sort(searchSort)
        : Order.find(filter).sort(searchSort).lean())
      const ordersById = new Map(matched.map((order) => [String(order._id), order]))
      const ordered = query.sort ? matched : rankedIds.map((id) => ordersById.get(id)).filter(Boolean)
      data = ordered.slice(skip, skip + limit)
      totalRecords = ordered.length
    } else if (viaShipment) {
      const [result] = await Shipment.aggregate([
        ...shipmentSearchPipeline(query, filter),
        { $facet: {
          data: [{ $sort: searchSort }, { $skip: skip }, { $limit: limit }],
          count: [{ $count: 'total' }],
        } },
      ])
      data = result.data
      totalRecords = result.count[0]?.total ?? 0
    } else {
      [data, totalRecords] = await Promise.all([
        Order.find(filter).sort(searchSort).skip(skip).limit(limit).lean(),
        Order.countDocuments(filter),
      ])
    }
    if (!viaShipment && data.length) {
      const shipments = await Shipment.find({ orderId: { $in: data.map(({ _id }) => _id) } })
        .select('orderId sellerId status carrierName trackingNumber').lean()
      const byOrder = new Map(shipments.map((shipment) => [String(shipment.orderId), shipment]))
      data = data.map((order) => {
        const shipment = byOrder.get(String(order._id))
        if (!shipment || shipment.sellerId !== order.sellerId) return order
        return { ...order, shipmentStatus: shipment.status, carrierName: shipment.carrierName,
          trackingNumber: shipment.trackingNumber, shippingLabelGenerated: true }
      })
    }
    return { data, pagination: { page, limit, totalRecords, totalPages: Math.ceil(totalRecords / limit) } }
  },
}
