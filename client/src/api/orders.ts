import type {
  CreateOrderInput,
  CarrierRate,
  OrderStatus,
  PackageDimensions,
  ShippingShipment,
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
  sellerId?: string,
): Promise<ShippingOrder> {
  return request<ShippingOrder>('/api/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ ...input, ...(sellerId ? { sellerId } : {}) }),
    headers: { 'Idempotency-Key': idempotencyKey },
  })
}

export function updateOrder(
  id: string,
  input: CreateOrderInput,
): Promise<ShippingOrder> {
  return request<ShippingOrder>(`/api/v1/orders/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

export function assignOrder(id: string, sellerId: string): Promise<ShippingOrder> {
  return request<ShippingOrder>(
    `/api/v1/orders/${encodeURIComponent(id)}/seller`,
    { method: 'PATCH', body: JSON.stringify({ sellerId }) },
  )
}

export function deleteOrder(id: string): Promise<void> {
  return request<void>(`/api/v1/orders/${encodeURIComponent(id)}`, {
    method: 'DELETE',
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

export async function getCarrierRates(
  orderId: string,
  dimensions: PackageDimensions,
): Promise<CarrierRate[]> {
  const response = await request<{ data: CarrierRate[] }>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/rates`,
    { method: 'POST', body: JSON.stringify({ dimensions }) },
  )
  return response.data
}

export function selectCarrierRate(
  orderId: string,
  rateId: string,
  dimensions: PackageDimensions,
  sellerId?: string,
): Promise<ShippingOrder> {
  return request<ShippingOrder>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/rate`,
    {
      method: 'POST',
      body: JSON.stringify({ rateId, dimensions ,sellerId}),
    },
  )
}

export function getShipment(orderId: string): Promise<ShippingShipment | null> {
  return request<ShippingShipment | null>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/shipment`,
  )
}

export function createShippingLabel(
  orderId: string,
  sellerId: string
): Promise<ShippingShipment> {
  return request<ShippingShipment>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/shipments/labels`,
    { method: 'POST', body: JSON.stringify({ sellerId }) },
  )
}

export function createShipmentManifest(
  orderId: string,
): Promise<ShippingShipment> {
  return request<ShippingShipment>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/shipments/manifest`,
    { method: 'POST', body: JSON.stringify({}) },
  )
}

export interface ShipmentStatusUpdate {
  shipment: ShippingShipment
  order: ShippingOrder
  duplicate: boolean
}

export function markShipmentStatus(
  orderId: string,
  status: 'PickedUp' | 'InTransit' | 'OutForDelivery' | 'Delivered',
): Promise<ShipmentStatusUpdate> {
  return request<ShipmentStatusUpdate>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/shipment/status`,
    { method: 'PATCH', body: JSON.stringify({ status }) },
  )
}
