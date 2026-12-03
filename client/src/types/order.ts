export const ORDER_STATUSES = ['Pending', 'In Transit', 'Delivered'] as const
export type OrderStatus = (typeof ORDER_STATUSES)[number]

export interface ShippingOrder {
  id: string
  orderNumber: string
  customerName: string
  origin: string
  destination: string
  status: OrderStatus
  shipmentDate: string
  estimatedDelivery: string
  packageCount: number
  weightKg: number
  createdAt: string
}

export interface CreateOrderInput {
  customerName: string
  origin: string
  destination: string
  shipmentDate: string
  estimatedDelivery: string
  packageCount: number
  weightKg: number
}
