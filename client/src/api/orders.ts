import type { CreateOrderInput, ShippingOrder } from '../types/order'

const apiBaseUrl = import.meta.env.VITE_API_BASE_URL ?? ''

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
      | { error?: string }
      | null
    throw new Error(body?.error ?? `Request failed (${response.status})`)
  }

  return (await response.json()) as T
}

export function getOrders(): Promise<ShippingOrder[]> {
  return request<ShippingOrder[]>('/orders')
}

export function getOrder(id: string): Promise<ShippingOrder> {
  return request<ShippingOrder>(`/orders/${encodeURIComponent(id)}`)
}

export function createOrder(input: CreateOrderInput): Promise<ShippingOrder> {
  return request<ShippingOrder>('/orders', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}
