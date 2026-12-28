import type { CarrierRate, ShippingOrder, ShippingShipment } from '../src/types/order'

export const order: ShippingOrder = {
  id: 'order-1',
  orderNumber: 'SH-TEST-0001',
  customerName: 'River Supply',
  origin: 'Austin',
  destination: 'Dallas',
  status: 'Pending',
  shipmentDate: '2026-12-20',
  estimatedDelivery: '2026-12-22',
  packageCount: 1,
  weightKg: 1,
  sellerId: 'seller-1',
  selectedRate: null,
  createdAt: '2026-12-20T00:00:00.000Z',
}

export const rate: CarrierRate = {
  rateId: 'rate-1',
  carrierCode: 'swiftship',
  carrierName: 'SwiftShip',
  serviceName: 'Express',
  currency: 'USD',
  price: 12,
  estimatedDeliveryDays: 2,
  dimensions: { lengthCm: 20, widthCm: 15, heightCm: 10 },
}

export const shipment: ShippingShipment = {
  id: 'shipment-1',
  orderId: order.id,
  carrierCode: rate.carrierCode,
  carrierName: rate.carrierName,
  serviceName: rate.serviceName,
  rateId: rate.rateId,
  price: rate.price,
  currency: rate.currency,
  trackingNumber: 'TRACK-001',
  labelReference: 'LABEL-001',
  manifestReference: null,
  manifestCreatedAt: null,
  status: 'LabelCreated',
  events: [],
  createdAt: order.createdAt,
  updatedAt: order.createdAt,
}
