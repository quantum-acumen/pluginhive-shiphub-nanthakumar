import type { CreateOrderInput, ShippingOrder } from '../types/order'

const configuredApiBaseUrl = import.meta.env.VITE_API_BASE_URL ?? ''
const apiBaseUrl = configuredApiBaseUrl
  .replace(/\/api\/v1\/?$/, '')
  .replace(/\/+$/, '')

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${apiBaseUrl}${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  })

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as
      | { error?: string | { message?: string } }
      | null
    const message =
      typeof body?.error === 'string'
        ? body.error
        : body?.error?.message
    throw new Error(message ?? `Request failed (${response.status})`)
  }

  return (await response.json()) as T
}

export interface OrderPage {
  data: ShippingOrder[]
  pagination: {
    page: number
    pageSize: number
    totalRecords: number
    totalPages: number
  }
}

export function getOrders(page = 1, pageSize = 10): Promise<OrderPage> {
  return request<OrderPage>(
    `/api/v1/orders?page=${page}&pageSize=${pageSize}`,
  )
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
