import { read, request } from './request'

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

export function listRateConfigurations(carrierId: string, filters: Record<string, string>, page: number) {
  const query = new URLSearchParams({ page: String(page) })
  for (const [key, value] of Object.entries(filters)) if (value.trim()) query.set(key, value.trim())
  return read<RateConfigurationPage>(`${path(carrierId)}?${query}`)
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
