import type { CarrierCapabilities } from '../api/references'

export function prepareCarrierCapabilities(value: CarrierCapabilities | null | undefined) {
  if (!value) return value
  const destinationCountries = value.destinationCountries.map((code) => code.trim().toUpperCase()).filter(Boolean)
  return {
    ...value,
    ...Object.fromEntries((['originCountries', 'destinationCountries', 'services', 'restrictedProductCategories', 'restrictedHsPrefixes'] as const).map((key) => [key, value[key].map((entry) => entry.trim()).filter(Boolean)])),
    destinationCountries,
    destinationRules: Object.fromEntries(Object.entries(value.destinationRules).filter(([key]) => destinationCountries.includes(key))),
  }
}

