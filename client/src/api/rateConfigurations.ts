import { read, request } from './request'

export interface CarrierRateCard {
  code: string
  name: string
  serviceName: string
  currency: string
  basePrice: number
  pricePerKg: number
  volumetricFactor: number
  deliveryDays: number
  maximumWeightKg: number
}

export interface RateConfigurationInput {
  sellerId: string | null
  service: string
  currency: string
  markupType: 'fixed' | 'percentage'
  markup: number
  shippingCharge: number
  surcharge: number
  isActive: boolean
  revision?: number
}

export interface RateConfiguration extends RateConfigurationInput {
  id: string
  revision: number
}

interface RateConfigurationPage {
  data: RateConfiguration[]
  pagination: { page: number; totalPages: number }
}

function path(carrierId: string) {
  return `/api/v1/carriers/${encodeURIComponent(carrierId)}/rate-configurations`
}

export async function getCarrierRateCard(carrierId: string) {
  const result = await read<{ data: CarrierRateCard }>(`/api/v1/carriers/${encodeURIComponent(carrierId)}/rate-card`)
  return result.data
}

export function listRateConfigurations(carrierId: string, page: number) {
  return read<RateConfigurationPage>(`${path(carrierId)}?page=${page}`)
}

export function saveRateConfiguration(carrierId: string, input: RateConfigurationInput, id?: string) {
  return request<RateConfiguration>(id ? `${path(carrierId)}/${encodeURIComponent(id)}` : path(carrierId), {
    method: id ? 'PATCH' : 'POST',
    body: JSON.stringify(input),
  })
}

export function listRateConfigurationHistory(carrierId: string, configurationId: string, page: number) {
  return read<{ data: { revision: number; actor: string; changedAt: string; after: RateConfigurationInput }[] }>(
    `${path(carrierId)}/${encodeURIComponent(configurationId)}/history?page=${page}`,
  )
}
