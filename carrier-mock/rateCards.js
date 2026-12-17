import rateCards from './rate-cards.json' with { type: 'json' }

const carrierCodes = new Set()
export const carrierProfiles = rateCards.map((card) => {
  const { code, name, serviceName, currency, basePrice, pricePerKg, volumetricFactor, deliveryDays, maximumWeightKg } = card
  if (typeof code !== 'string' || !/^[a-z0-9_-]+$/.test(code) || carrierCodes.has(code) ||
      ![name, serviceName].every((value) => typeof value === 'string' && value.trim() && value.length <= 120) ||
      typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) ||
      ![basePrice, pricePerKg, volumetricFactor].every((amount) => Number.isFinite(amount) && amount >= 0) ||
      !Number.isSafeInteger(deliveryDays) || deliveryDays < 1 ||
      !Number.isFinite(maximumWeightKg) || maximumWeightKg <= 0) {
    throw new Error('Invalid carrier rate card in rate-cards.json.')
  }
  carrierCodes.add(code)
  return { code, name, serviceName, currency, basePrice, pricePerKg, volumetricFactor, deliveryDays, maximumWeightKg }
})
