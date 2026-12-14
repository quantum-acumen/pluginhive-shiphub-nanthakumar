import { Order } from '../models/Order.js'
import { Shipment } from '../models/Shipment.js'
import {escapeRegex} from '../utils/regex.js'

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
    const order = await Order.findOne({ _id: id, ...(sellerId ? { sellerId } : {}) }).lean()
    if (includeLabel && order && !order.generatedLabel) {
      order.shippingLabelGenerated = Boolean(await Shipment.exists({ orderId: id }))
    }
    return order
  },
  updateStatus: (id, status, sellerId, previousStatus) =>
    Order.findOneAndUpdate(
      {
        _id: id,
        ...(sellerId ? { sellerId } : {}),
        ...(previousStatus ? { status: previousStatus } : {}),
        'labelRequest.token': { $exists: false },
      },
      { status },
      { new: true, runValidators: true },
    ).lean(),
  cancelBeforeLabel: (id, cancellation) =>
    Order.findOneAndUpdate(
      { _id: id, status: 'Pending', generatedLabel: { $exists: false }, 'labelRequest.token': { $exists: false } },
      { $set: { status: 'Cancelled', cancellation } },
      { returnDocument: 'after', runValidators: true },
    ).lean(),
  reserveLabel: (order, token, startedAt, staleBefore) =>
    Order.findOneAndUpdate(
      {
        _id: order.id,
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
        _id: id, ...(sellerId ? { sellerId } : {}), status: 'Pending',
        generatedLabel: { $exists: false }, 'labelRequest.token': { $exists: false },
        ...(expectedOrder ? rateInputs(expectedOrder) : {}),
      },
      { selectedRate },
      { new: true, runValidators: true },
    ).lean(),
  findByIdempotencyKey: (key) =>
    Order.findOne({
      idempotencyKey: key,
      // ...(sellerId ? { sellerId } : {}),
    })
      .select('+requestHash +idempotencyKey')
      .lean(),
  create: (order) => Order.create(order),
  updateDetails: (id, changes, sellerId, expectedOrder) =>
    Order.findOneAndUpdate(
      {
        _id: id, ...(sellerId ? { sellerId } : {}), status: 'Pending',
        generatedLabel: { $exists: false },
        'labelRequest.token': { $exists: false },
        ...rateInputs(expectedOrder),
      },
      {
        $set: changes,
        ...(Object.entries(rateInputs(expectedOrder)).some(([key, value]) => changes[key] !== value)
          ? { $unset: { selectedRate: 1 } } : {}),
      },
      { new: true, runValidators: true },
    ).lean(),
  saveGeneratedLabel: (order, generatedLabel, token) =>
    Order.findOneAndUpdate(
      {
        _id: order.id,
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
  assignSeller: (id, sellerId) =>
    Order.findOneAndUpdate(
      { _id: id, status: 'Pending', 'selectedRate.rateId': { $exists: false } },
      { $set: { sellerId } },
      { new: true, runValidators: true },
    ).lean(),
  deleteById: (id) =>
    Order.findOneAndDelete({
      _id: id,
      status: 'Pending',
      'selectedRate.rateId': { $exists: false },
    }).lean(),
}
