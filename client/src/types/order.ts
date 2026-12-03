export type OrderStatus = 'Pending' | 'In Transit' | 'Delivered'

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
