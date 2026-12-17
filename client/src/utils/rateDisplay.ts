export function rateMoney(amount: number, currency: string) {
  if (!/^[A-Z]{3}$/.test(currency)) return String(amount)
  return `${new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount)} ${currency}`
}

export function currencyStep(currency: string) {
  if (!/^[A-Z]{3}$/.test(currency)) return 0.01
  const decimals = new Intl.NumberFormat(undefined, { style: 'currency', currency }).resolvedOptions().maximumFractionDigits
  return 10 ** -(decimals ?? 2)
}

const unavailableReasons = new Map([
  ['inactive_service', 'Service is inactive'],
  ['ineffective_configuration', 'No rate is effective on this date'],
  ['unsupported_origin', 'Origin is outside the service zone'],
  ['unsupported_destination', 'Destination is outside the service zone'],
  ['unsupported_product_category', 'Product category is unsupported or missing'],
  ['unsupported_dimensions', 'Package dimensions exceed the service limits'],
  ['unsupported_weight', 'Chargeable weight exceeds the service limit'],
  ['no_matching_slab', 'No weight slab covers this shipment'],
  ['circuit_open', 'Carrier service is temporarily unavailable'],
])

export function rateUnavailableMessage(reason: string) {
  return unavailableReasons.get(reason) ?? 'Carrier service is temporarily unavailable'
}
