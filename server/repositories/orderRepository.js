import { Order } from '../models/Order.js'

export const orderRepository = {
  listPage: async (skip, limit) => {
    const [orders, totalRecords] = await Promise.all([
      Order.find().sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
      Order.countDocuments(),
    ])
    return { orders, totalRecords }
  },
  findById: (id) => Order.findById(id).lean(),
  findByIdempotencyKey: (key) =>
    Order.findOne({ idempotencyKey: key })
      .select('+requestHash +idempotencyKey')
      .lean(),
  create: (order) => Order.create(order),
}
