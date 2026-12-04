import { Order } from '../models/Order.js'

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export const orderRepository = {
  listPage: async (skip, limit, customerName) => {
    const filter = customerName
      ? { customerName: { $regex: escapeRegex(customerName), $options: 'i' } }
      : {}
    const [orders, totalRecords] = await Promise.all([
      Order.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
      Order.countDocuments(filter),
    ])
    return { orders, totalRecords }
  },
  findById: (id) => Order.findById(id).lean(),
  updateStatus: (id, status) =>
    Order.findByIdAndUpdate(id, { status }, { new: true, runValidators: true }).lean(),
  findByIdempotencyKey: (key) =>
    Order.findOne({ idempotencyKey: key })
      .select('+requestHash +idempotencyKey')
      .lean(),
  create: (order) => Order.create(order),
}
