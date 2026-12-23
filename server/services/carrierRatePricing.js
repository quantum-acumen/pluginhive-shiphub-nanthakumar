import { HttpError } from '../errors.js'
import { determineShipmentType, normalizeCountry, normalizeShipmentType } from './shipmentDetails.js'
import { isValidDate } from '../utils/commons.js'
import { isCurrencyAmount, rateCurrencies, toMinorUnits, fromMinorUnits, roundRatio } from './rateMoney.js'

export const rateDimensionFields = ['lengthCm', 'widthCm', 'heightCm']
const allowed = new Set([
  'serviceName', 'zone', 'currency', 'pricingType', 'basePrice', 'pricePerKg', 'slabs',
  'minimumWeightKg', 'maximumWeightKg', 'volumetricDivisor', 'roundingIncrementKg', 'maximumDimensions',
  'shipmentType', 'originCountries', 'destinationCountries', 'surcharge', 'customsProcessingFee', 'estimatedDutiesAndTaxes',
  'origins', 'destinations', 'productCategories', 'deliveryDays', 'effectiveStart', 'effectiveEnd', 'isActive', 'revision',
])
export const normalizeRateText = (value) => value?.trim().toLowerCase() ?? ''
const object = (value) => value && typeof value === 'object' && !Array.isArray(value)
const bounded = (value, min, max, places = 3) => typeof value === 'number' && Number.isFinite(value) &&
  value >= min && value <= max && Number(value.toFixed(places)) === value
const text = (value) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 120 &&
  ![...value.trim()].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
const invalid = (code = 'INVALID_CARRIER_RATE_CONFIGURATION') => new HttpError(400, code, 'Check the carrier rate configuration.')

function textList(values = []) {
  if (!Array.isArray(values) || values.length > 100 || !values.every(text)) throw invalid()
  return [...new Set(values.map(normalizeRateText))]
}

export function validateCarrierRateConfiguration(input) {
  if (!object(input) || Object.keys(input).some((field) => !allowed.has(field))) throw invalid()
  const { currency, pricingType, minimumWeightKg, maximumWeightKg, volumetricDivisor, roundingIncrementKg,
    deliveryDays, effectiveStart, effectiveEnd = null, isActive } = input
  const shipmentType = input.shipmentType == null ? undefined : normalizeShipmentType(input.shipmentType)
  const countryList = (list, label) => textList(list).map((code) => normalizeCountry(code, label))
  const originCountries = countryList(input.originCountries, 'Origin country')
  const destinationCountries = countryList(input.destinationCountries, 'Destination country')
  const charges = Object.fromEntries(['surcharge', 'customsProcessingFee', 'estimatedDutiesAndTaxes'].flatMap((field) =>
    input[field] == null ? [] : [[field, input[field]]]))
  if (!rateCurrencies.includes(currency)) throw invalid('INVALID_RATE_CURRENCY')
  if (Object.values(charges).some((amount) => !isCurrencyAmount(amount, currency)) ||
      (shipmentType !== 'INTERNATIONAL' && (charges.customsProcessingFee || charges.estimatedDutiesAndTaxes))) {
    throw invalid('INVALID_RATE_PRICE')
  }
  if (!Number.isSafeInteger(volumetricDivisor) || volumetricDivisor < 1 || volumetricDivisor > 1_000_000) {
    throw invalid('INVALID_VOLUMETRIC_DIVISOR')
  }
  if (!isValidDate(effectiveStart) || (effectiveEnd !== null && (!isValidDate(effectiveEnd) || effectiveEnd < effectiveStart))) {
    throw invalid('INVALID_RATE_DATES')
  }
  if (!text(input.serviceName) || !text(input.zone) || !['linear', 'slab'].includes(pricingType) ||
      !bounded(minimumWeightKg, 0, 500) || !bounded(maximumWeightKg, 0.001, 500) ||
      minimumWeightKg > maximumWeightKg || !bounded(roundingIncrementKg, 0.001, maximumWeightKg) ||
      !Number.isSafeInteger(deliveryDays) || deliveryDays < 1 || deliveryDays > 365 || typeof isActive !== 'boolean') throw invalid()

  const maximumDimensions = input.maximumDimensions ?? { lengthCm: 300, widthCm: 300, heightCm: 300 }
  if (!object(maximumDimensions) || !rateDimensionFields.every((field) => bounded(maximumDimensions[field], 0.001, 300))) throw invalid()
  let pricing
  if (pricingType === 'linear') {
    if (![input.basePrice, input.pricePerKg].every((value) => isCurrencyAmount(value, currency))) throw invalid('INVALID_RATE_PRICE')
    pricing = { basePrice: input.basePrice, pricePerKg: input.pricePerKg, slabs: [] }
  } else {
    if (!Array.isArray(input.slabs) || !input.slabs.length ||
        !input.slabs.every((slab) => object(slab) && bounded(slab.fromKg, 0, maximumWeightKg) &&
          bounded(slab.toKg, 0.001, maximumWeightKg) && slab.fromKg < slab.toKg)) throw invalid('INVALID_WEIGHT_SLAB')
    if (!input.slabs.every((slab) => isCurrencyAmount(slab.price, currency))) throw invalid('INVALID_RATE_PRICE')
    const slabs = input.slabs.map(({ fromKg, toKg, price }) => ({ fromKg, toKg, price })).sort((a, b) => a.fromKg - b.fromKg)
    if (slabs.some((slab, index) => index > 0 && slab.fromKg < slabs[index - 1].toKg)) {
      throw invalid('OVERLAPPING_WEIGHT_SLABS')
    }
    pricing = { slabs }
  }
  return {
    ...(shipmentType ? { shipmentType } : {}),
    originCountries, destinationCountries, ...charges,
    serviceName: input.serviceName.trim(), zone: input.zone.trim(), currency, pricingType, ...pricing,
    minimumWeightKg, maximumWeightKg, volumetricDivisor, roundingIncrementKg,
    maximumDimensions: Object.fromEntries(rateDimensionFields.map((key) => [key, maximumDimensions[key]])),
    deliveryDays, effectiveStart, effectiveEnd, isActive,
    origins: textList(input.origins), destinations: textList(input.destinations), productCategories: textList(input.productCategories),
  }
}

export function validateRateShipment(input) {
  if (!object(input) || !text(input.origin) || !text(input.destination) ||
      (input.productCategory != null && !text(input.productCategory)) ||
      typeof input.weightKg !== 'number' || !Number.isFinite(input.weightKg) || input.weightKg <= 0 || input.weightKg > 500 ||
      !object(input.dimensions) || !rateDimensionFields.every((key) =>
        typeof input.dimensions[key] === 'number' && Number.isFinite(input.dimensions[key]) &&
        input.dimensions[key] > 0 && input.dimensions[key] <= 300)) {
    throw new HttpError(400, 'INVALID_RATE_SHIPMENT', 'Check the shipment locations, weight and package dimensions.')
  }
  if (input.senderCountryCode != null || input.receiverCountryCode != null) {
    const senderCountryCode = normalizeCountry(input.senderCountryCode, 'Sender country')
    const receiverCountryCode = normalizeCountry(input.receiverCountryCode, 'Receiver country')
    return { ...input, senderCountryCode, receiverCountryCode, shipmentType: determineShipmentType(senderCountryCode, receiverCountryCode) }
  }
  return { ...input, shipmentType: undefined }
}

function decimal(value) {
  const [coefficient, exponent = '0'] = String(value).split('e')
  const [whole, fraction = ''] = coefficient.split('.')
  const scale = fraction.length - Number(exponent)
  const digits = BigInt(whole + fraction)
  return scale < 0 ? [digits * 10n ** BigInt(-scale), 1n] : [digits, 10n ** BigInt(scale)]
}

export function calculateCarrierBaseRate(configuration, shipment, day) {
  if ((configuration.shipmentType ?? 'DOMESTIC') !== (shipment.shipmentType ?? 'DOMESTIC')) return { reason: 'unsupported_shipment_type' }
  if (configuration.originCountries?.length && !configuration.originCountries.includes(shipment.senderCountryCode)) return { reason: 'unsupported_origin' }
  if (configuration.destinationCountries?.length && !configuration.destinationCountries.includes(shipment.receiverCountryCode)) return { reason: 'unsupported_destination' }
  if (!configuration.isActive) return { reason: 'inactive_service' }
  if (configuration.effectiveStart > day || (configuration.effectiveEnd && configuration.effectiveEnd < day)) {
    return { reason: 'ineffective_configuration' }
  }
  for (const [restriction, field, reason] of [
    ['origins', 'origin', 'unsupported_origin'], ['destinations', 'destination', 'unsupported_destination'],
    ['productCategories', 'productCategory', 'unsupported_product_category'],
  ]) {
    if (configuration[restriction].length && !configuration[restriction].includes(normalizeRateText(shipment[field]))) return { reason }
  }
  if (rateDimensionFields.some((field) => shipment.dimensions[field] > configuration.maximumDimensions[field])) {
    return { reason: 'unsupported_dimensions' }
  }

  if (configuration.legacyVolumetricFactor != null) {
    const { lengthCm, widthCm, heightCm } = shipment.dimensions
    const volumetricWeightKg = (lengthCm * widthCm * heightCm) / configuration.volumetricDivisor
    const chargeableWeightKg = Math.max(shipment.weightKg, volumetricWeightKg)
    if (chargeableWeightKg > configuration.maximumWeightKg) return { reason: 'unsupported_weight' }
    const origin = normalizeRateText(shipment.origin)
    const destination = normalizeRateText(shipment.destination)
    const multiplier = origin === destination ? configuration.legacySameLocationMultiplier
      : origin[0] === destination[0] ? configuration.legacySameInitialMultiplier : configuration.legacyOtherRouteMultiplier
    const amount = (configuration.basePrice + chargeableWeightKg * configuration.pricePerKg +
      volumetricWeightKg * configuration.legacyVolumetricFactor) * multiplier
    return { price: Number(amount.toFixed(2)), currency: configuration.currency, chargeableWeightKg, volumetricWeightKg }
  }

  // Keep the exact decimal volume and actual weight until rounding up to the configured increment.
  const [volume, volumeDenominator] = rateDimensionFields.reduce(([numerator, denominator], field) => {
    const [n, d] = decimal(shipment.dimensions[field])
    return [numerator * n, denominator * d]
  }, [1n, BigInt(configuration.volumetricDivisor)])
  const [actual, actualDenominator] = decimal(shipment.weightKg)
  const increment = BigInt(Math.round(configuration.roundingIncrementKg * 1000))
  const minimum = BigInt(Math.round(configuration.minimumWeightKg * 1000))
  const maximum = BigInt(Math.round(configuration.maximumWeightKg * 1000))
  const roundedGrams = [actual, volume, minimum].map((numerator, i) => {
    const divisor = [actualDenominator, volumeDenominator, 1000n][i] * increment
    return ((numerator * 1000n + divisor - 1n) / divisor) * increment
  }).reduce((largest, weight) => weight > largest ? weight : largest, 0n)
  if (roundedGrams > maximum) return { reason: 'unsupported_weight' }

  const { currency } = configuration
  const chargeableWeightKg = Number(roundedGrams) / 1000
  const slab = configuration.pricingType === 'slab'
    ? configuration.slabs.find(({ fromKg, toKg }) => fromKg < chargeableWeightKg && chargeableWeightKg <= toKg)
    : null
  if (configuration.pricingType === 'slab' && !slab) return { reason: 'no_matching_slab' }
  const price = slab
    ? toMinorUnits(slab.price, currency)
    : toMinorUnits(configuration.basePrice, currency) +
      roundRatio(toMinorUnits(configuration.pricePerKg, currency) * roundedGrams, 1000n)
  const volumetricWeightKg = rateDimensionFields.reduce((volume, field) => volume * shipment.dimensions[field], 1) /
    configuration.volumetricDivisor
  // Rate Calculation Step 02 -> Add shipping fees and keep estimated import duties and taxes separate.
  const { surcharge, customsProcessingFee, estimatedDutiesAndTaxes } = configuration
  const shippingPrice = price + toMinorUnits(surcharge ?? 0, currency) + toMinorUnits(customsProcessingFee ?? 0, currency)
  return { price: fromMinorUnits(shippingPrice, currency), currency, chargeableWeightKg, volumetricWeightKg,
    ...(surcharge || customsProcessingFee ? { baseRate: fromMinorUnits(price, currency), surcharge, customsProcessingFee } : {}),
    ...(estimatedDutiesAndTaxes != null ? { estimatedDutiesAndTaxes } : {}) }
}
