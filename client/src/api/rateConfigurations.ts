import type { PackageDimensions, ShipmentType } from '../types/order'
import { read, request } from './request'

export interface CarrierRateCard {
  code: string
  name: string
  serviceName: string | null
  currency: string | null
  basePrice: number | null
  pricePerKg: number | null
  volumetricFactor: number | null
  deliveryDays: number | null
  maximumWeightKg: number | null
}

export async function getCarrierRateCard(carrierId: string) {
  const result = await read<{ data: CarrierRateCard }>(`/api/v1/carriers/${encodeURIComponent(carrierId)}/rate-card`)
  return result.data
}

export interface WeightSlab {
  fromKg: number
  toKg: number
  price: number
}

export interface BaseRateConfigurationInput {
  serviceId: string
  serviceName: string
  shipmentType?: ShipmentType
  originCountries?: string[]
  destinationCountries?: string[]
  surcharge?: number
  customsProcessingFee?: number
  estimatedDutiesAndTaxes?: number
  zone: string
  currency: string
  pricingType: 'linear' | 'slab'
  basePrice?: number | null
  pricePerKg?: number | null
  slabs: WeightSlab[]
  minimumWeightKg: number
  maximumWeightKg: number
  volumetricDivisor: number
  roundingIncrementKg: number
  maximumDimensions: PackageDimensions
  origins: string[]
  destinations: string[]
  productCategories: string[]
  deliveryDays: number
  effectiveStart: string
  effectiveEnd: string | null
  isActive: boolean
  revision?: number
}

export interface BaseRateConfiguration extends BaseRateConfigurationInput {
  id: string
  revision: number
  createdBy: string
  updatedBy: string
  createdAt: string
  updatedAt: string
}

const baseRatePath = (carrierId: string) => `/api/v1/carriers/${encodeURIComponent(carrierId)}/rate-card/configurations`

function prepareBaseRate(input: BaseRateConfigurationInput) {
  const entries = (values: string[]) => values.map((value) => value.trim()).filter(Boolean)
  return { ...input, origins: entries(input.origins), destinations: entries(input.destinations),
    productCategories: entries(input.productCategories),
    originCountries: entries(input.originCountries ?? []), destinationCountries: entries(input.destinationCountries ?? []),
    ...(input.shipmentType !== 'INTERNATIONAL' ? { customsProcessingFee: undefined, estimatedDutiesAndTaxes: undefined } : {}),
  }
}

export function listBaseRates(carrierId: string) {
  return read<{ data: BaseRateConfiguration[]; currencies: string[] }>(baseRatePath(carrierId))
}

export function saveBaseRate(carrierId: string, input: BaseRateConfigurationInput, id?: string) {
  return request<BaseRateConfiguration>(baseRatePath(carrierId) + (id ? `/${encodeURIComponent(id)}` : ''), {
    method: id ? 'PATCH' : 'POST', body: JSON.stringify(prepareBaseRate(input)),
  })
}

export function setBaseRateStatus(carrierId: string, rate: BaseRateConfiguration) {
  return request<BaseRateConfiguration>(`${baseRatePath(carrierId)}/${encodeURIComponent(rate.id)}/status`, {
    method: 'PATCH', body: JSON.stringify({ revision: rate.revision, isActive: !rate.isActive }),
  })
}

export function getBaseRateHistory(carrierId: string, id: string, page: number) {
  return read<{ data: { revision: number; changedAt: string; actor: string; after: BaseRateConfigurationInput }[] }>(
    `${baseRatePath(carrierId)}/${encodeURIComponent(id)}/history?page=${page}`,
  )
}

export interface CarrierService {
  id: string
  code: string
  name: string
  isActive: boolean
}

const carrierServicesPath = (carrierId: string) => `/api/v1/carriers/${encodeURIComponent(carrierId)}/services`

export async function listCarrierServices(carrierId: string) {
  return (await read<{ data: CarrierService[] }>(carrierServicesPath(carrierId))).data
}

export function saveCarrierService(carrierId: string, input: Partial<Omit<CarrierService, 'id'>>, id?: string) {
  return request<CarrierService>(carrierServicesPath(carrierId) + (id ? `/${encodeURIComponent(id)}` : ''), {
    method: id ? 'PATCH' : 'POST',
    body: JSON.stringify(input),
  })
}
