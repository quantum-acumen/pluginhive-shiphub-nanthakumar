import { request } from './request'

export interface Seller {
  id: string
  name: string
  email: string
  address: string | null
  carrierId: string | null
  carrierName: string | null
  isActive: any
  createdAt: string
  updatedAt: string
}

export interface Carrier {
  id: string
  name: string
  contactEmail: string | null
  phone: string | null
  sellerCount: number
  createdAt: string
  updatedAt: string
}

export interface SellerInput {
  name: string
  email: string
  address?: string | null
  carrierId?: string | null
}

export interface SellerAccountInput extends SellerInput {
  password: string
}

export interface CarrierInput {
  name: string
  contactEmail?: string | null
  phone?: string | null
}

interface ListResponse<T> {
  data: T[]
}

export async function getSellers(): Promise<Seller[]> {
  const result = await request<ListResponse<Seller>>('/api/v1/sellers')
  return result.data
}

export function createSeller(input: SellerInput): Promise<Seller> {
  return request<Seller>('/api/v1/sellers', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function createSellerAccount(input: SellerAccountInput): Promise<Seller> {
  return request<Seller>('/api/v1/sellers', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function updateSeller(
  id: string,
  input: Partial<SellerInput> & { isActive?: boolean; password?: string },
): Promise<Seller> {
  return request<Seller>(`/api/v1/sellers/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
}

export function deleteSeller(id: string): Promise<void> {
  return request<void>(`/api/v1/sellers/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

export async function getCarriers(): Promise<Carrier[]> {
  const result = await request<ListResponse<Carrier>>('/api/v1/carriers')
  return result.data
}

export function createCarrier(input: CarrierInput): Promise<Carrier> {
  return request<Carrier>('/api/v1/carriers', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function updateCarrier(
  id: string,
  input: Partial<CarrierInput>,
): Promise<Carrier> {
  return request<Carrier>(`/api/v1/carriers/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
}

export function deleteCarrier(id: string): Promise<void> {
  return request<void>(`/api/v1/carriers/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}
