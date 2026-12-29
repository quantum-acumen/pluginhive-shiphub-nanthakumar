import { OrderStatusView } from '../models/OrderStatusView.js'
import { escapeRegex } from '../utils/regex.js'
import { parseOrderListQuery } from '../utils/validations.js'

export async function listDashboardOrders(query, sellerId) {
  const { page, pageSize, customerName, shipmentType } = parseOrderListQuery(query)
  const filter = {
    sellerId,
    deleted: false,
    ...(shipmentType ? { shipmentType } : {}),
    $expr: { $gte: ['$orderRevision', { $ifNull: ['$minimumOrderRevision', 0] }] },
  }
  if (customerName) filter.customerName = { $regex: escapeRegex(customerName), $options: 'i' }

  const [rows, totalRecords] = await Promise.all([
    OrderStatusView.find(filter)
      .select('orderNumber customerName source shipmentType origin destination shipmentDate estimatedDelivery orderStatus shipmentStatus carrierCode carrierName trackingNumber')
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .lean(),
    OrderStatusView.countDocuments(filter),
  ])
  return {
    data: rows.map(({ _id, shipmentDate, estimatedDelivery, ...row }) => ({
      id: String(_id),
      ...row,
      shipmentDate: shipmentDate.toISOString().slice(0, 10),
      estimatedDelivery: estimatedDelivery.toISOString().slice(0, 10),
      shipmentStatus: row.shipmentStatus ?? null,
      carrierCode: row.carrierCode ?? null,
      carrierName: row.carrierName ?? null,
      trackingNumber: row.trackingNumber ?? null,
    })),
    pagination: { page, pageSize, totalRecords, totalPages: Math.ceil(totalRecords / pageSize) },
  }
}
