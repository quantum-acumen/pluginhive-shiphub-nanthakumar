import { read, request } from './request'
import { graphqlQuery } from './graphql'

export interface Seller {
  id: string
  name: string
  email: string
  address: string | null
  carrierIds: string[]
  carrierId: string | null
  carrierName: string | null
  businessCategories: string[]
  otherBusinessCategory: string | null
  isActive: boolean | null
  createdAt: string
  updatedAt: string
}

export interface PermittedCarrier {
  id: string
  name: string
  code: string
  hasRateIntegration: boolean
  isActive: boolean
  services: {
    id: string
    name: string
    minimumDeliveryDays: number
    maximumDeliveryDays: number
    maximumWeightKg: number
    currencies: string[]
  }[]
}

export interface CarrierCapabilities {
  shipmentTypes: 'DOMESTIC'[]
  originCountries: string[]
  destinationCountries: string[]
  services: string[]
  maximumWeightKg: number | null
  maximumDimensions: { lengthCm: number; widthCm: number; heightCm: number } | null
  restrictedProductCategories: string[]
}

export interface Carrier {
  shippingCapabilities?: CarrierCapabilities | null
  serviceName?: string | null
  id: string
  name: string
  code: string
  carrierCode: string
  trackingUrlTemplate: string | null
  hasRateIntegration: boolean
  isActive: boolean
  contactEmail: string | null
  phone: string | null
  sellerCount: number
  createdAt: string
  updatedAt: string
}

export interface BusinessCategorySelection {
  businessCategories: string[]
  otherBusinessCategory: string
}

export interface SellerInput {
  name: string
  email: string
  address?: string | null
  carrierIds?: string[]
  carrierId?: string | null
  businessCategories?: string[]
  otherBusinessCategory?: string | null
}

export interface SellerAccountInput extends SellerInput {
  password: string
}

export interface CarrierInput {
  shippingCapabilities?: CarrierCapabilities | null
  isActive?: boolean
  name: string
  code: string
  trackingUrlTemplate: string
  contactEmail?: string | null
  phone?: string | null
}

interface ListResponse<T> {
  data: T[]
}

export async function getSellers(revision = 0): Promise<Seller[]> {
  const result = await graphqlQuery<{ sellers: Seller[] }, Record<string, never>>(
    `query Sellers {
      sellers {
        id name email address carrierIds carrierId carrierName businessCategories otherBusinessCategory isActive createdAt updatedAt
      }
    }`,
    {},
    revision,
  )
  return result.sellers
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
  const result = await read<ListResponse<Carrier>>('/api/v1/carriers')
  return result.data
}

export async function getPermittedCarriers(revision = 0): Promise<PermittedCarrier[]> {
  const result = await read<ListResponse<PermittedCarrier>>('/api/v1/carriers/permitted', revision)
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

export interface ReferencePage<T> {
  data: T[]
  pagination: { page: number; pageSize: number; totalPages: number }
}

function getReferencePage<T>(resource: 'sellers' | 'carriers', page: number) {
  const query = new URLSearchParams({ page: String(page) })
  return read<ReferencePage<T>>(`/api/v1/${resource}?${query}`)
}

export const listSellerPage = (page: number) =>
  getReferencePage<Seller>('sellers', page)

export async function getSellerBusinessCategories() {
  return (await read<ListResponse<string>>('/api/v1/sellers/business-categories')).data
}
export const listCarrierPage = (page: number) =>
  getReferencePage<Carrier>('carriers', page)
