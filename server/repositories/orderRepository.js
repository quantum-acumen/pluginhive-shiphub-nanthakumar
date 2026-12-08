import { Order } from '../models/Order.js'
import {escapeRegex} from '../utils/regex.js'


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
  findById: (id, sellerId) =>
    Order.findOne({ _id: id, ...(sellerId ? { sellerId } : {}) }).lean(),
  updateStatus: (id, status, sellerId, previousStatus) =>
    Order.findOneAndUpdate(
      {
        _id: id,
        ...(sellerId ? { sellerId } : {}),
        ...(previousStatus ? { status: previousStatus } : {}),
      },
      { status },
      { new: true, runValidators: true },
    ).lean(),
  selectRate: (id, sellerId, selectedRate) =>
    Order.findOneAndUpdate(
      { _id: id, ...(sellerId ? { sellerId } : {}), status: 'Pending' },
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
  updateDetails: (id, changes) =>
    Order.findOneAndUpdate(
      { _id: id, status: 'Pending', 'selectedRate.rateId': { $exists: false } },
      { $set: changes },
      { new: true, runValidators: true },
    ).lean(),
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
