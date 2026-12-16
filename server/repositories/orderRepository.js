import { Types } from 'mongoose'
import { Order } from '../models/Order.js'
import { OrderStatusView } from '../models/OrderStatusView.js'
import { Shipment } from '../models/Shipment.js'
import { escapeRegex } from '../utils/regex.js'
import { dashboardEvent, withDashboardEvent } from '../db/dashboardEvents.js'

const liveOrder = { dashboardDeleted: { $ne: true } }
const searchSort = { shipmentDate: -1, _id: -1 }

export function orderSearchFilter({ customerName, sellerId, status, shipmentDate }) {
  return {
    ...liveOrder,
    ...(customerName ? { customerName: { $regex: escapeRegex(customerName), $options: 'i' } } : {}),
    ...(sellerId ? { sellerId } : {}),
    ...(status ? { status } : {}),
    ...(shipmentDate ? { shipmentDate } : {}),
  }
}

export function shipmentSearchPipeline({ carrier, trackingNumber }, orderFilter) {
  return [
    { $match: {
      ...(carrier ? { carrierCode: carrier } : {}),
      ...(trackingNumber ? { trackingNumber } : {}),
    } },
    { $lookup: {
      from: Order.collection.name,
      localField: 'orderId',
      foreignField: '_id',
      pipeline: [
        { $match: orderFilter },
        { $unset: ['generatedLabel', 'requestHash', 'idempotencyKey'] },
        { $set: { shippingLabelGenerated: true } },
      ],
      as: 'order',
    } },
    { $unwind: '$order' },
    { $replaceWith: '$order' },
  ]
}

function rateInputs(order) {
  const { origin, destination, packageCount, weightKg } = order
  return { origin, destination, packageCount, weightKg }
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
  listPage: async (skip, limit, customerName, sellerId) => {
    const filter = {
      ...liveOrder,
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
  cancelBeforeLabel: (id, cancellation) =>
    Order.findOneAndUpdate(
      { _id: id, ...liveOrder, status: 'Pending', generatedLabel: { $exists: false }, 'labelRequest.token': { $exists: false } },
      withDashboardEvent('OrderStatusChanged', { $set: { status: 'Cancelled', cancellation } }),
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
  findByIdempotencyKey: (key) =>
    Order.findOne({
      idempotencyKey: key,
      ...liveOrder,
      // ...(sellerId ? { sellerId } : {}),
    })
      .select('+requestHash +idempotencyKey')
      .lean(),
  // Order Step 14 -> One MongoDB insert stores the order and its pending OrderCreated projection revision. Creation uses no SQS publish.
  create: (order) => Order.create({ ...order, ...dashboardEvent('OrderCreated'), dashboardRevision: 1 }),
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
        ...(Object.entries(rateInputs(expectedOrder)).some(([key, value]) => changes[key] !== value)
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
  assignSeller: async (id, sellerId) => {
    const eligible = { _id: id, ...liveOrder, status: 'Pending', 'selectedRate.rateId': { $exists: false } }
    const order = await Order.findOne(eligible).select('dashboardRevision').lean()
    if (!order) return null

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
        withDashboardEvent('OrderAssigned', { $set: { sellerId } }),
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
        $unset: { idempotencyKey: 1, requestHash: 1 },
      }),
      { returnDocument: 'after' },
    ).lean(),
  searchOrders: async (query, page = 1, limit = 10, rankedIds) => {
    const skip = (page - 1) * limit
    const filter = orderSearchFilter(query)
    const viaShipment = Boolean(query.carrier || query.trackingNumber)
    let data
    let totalRecords
    if (rankedIds) {
      filter._id = { $in: rankedIds.map((id) => new Types.ObjectId(id)) }
      const matched = rankedIds.length === 0 ? [] : await (viaShipment
        ? Shipment.aggregate(shipmentSearchPipeline(query, filter))
        : Order.find(filter).lean())
      const ordersById = new Map(matched.map((order) => [String(order._id), order]))
      const ordered = rankedIds.map((id) => ordersById.get(id)).filter(Boolean)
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
    return { data, pagination: { page, limit, totalRecords, totalPages: Math.ceil(totalRecords / limit) } }
  },
}
