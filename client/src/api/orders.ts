import type {
  CreateOrderInput,
  OrderStatus,
  ShippingOrder,
} from '../types/order'
import { request } from './request'

export interface OrderPage {
  data: ShippingOrder[]
  pagination: {
    page: number
    pageSize: number
    totalRecords: number
    totalPages: number
  }
}

export function getOrders(
  page = 1,
  pageSize = 10,
  customerName = '',
): Promise<OrderPage> {
  const query = new URLSearchParams({
    page: String(page),
    pageSize: String(pageSize),
  })
  if (customerName.trim()) query.set('customerName', customerName.trim())
  return request<OrderPage>(`/api/v1/orders?${query}`)
}

export function getOrder(id: string): Promise<ShippingOrder> {
  return request<ShippingOrder>(`/api/v1/orders/${encodeURIComponent(id)}`)
}

export function createOrder(
  input: CreateOrderInput,
  idempotencyKey: string,
): Promise<ShippingOrder> {
  return request<ShippingOrder>('/api/v1/orders', {
    method: 'POST',
    body: JSON.stringify(input),
    headers: { 'Idempotency-Key': idempotencyKey },
  })
}

export function updateOrderStatus(
  id: string,
  status: OrderStatus,
): Promise<ShippingOrder> {
  return request<ShippingOrder>(
    `/api/v1/orders/${encodeURIComponent(id)}/status`,
    {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    },
  )
}
