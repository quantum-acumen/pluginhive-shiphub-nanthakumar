import { HttpError } from '../errors.js'
import { dimensionFields, normalizeCountry, normalizeShipmentType, validateDimensions } from './shipmentDetails.js'

const normalizeText = (value) => value.trim().toLowerCase()
const invalid = () => new HttpError(400, 'INVALID_CARRIER_CAPABILITIES', 'Check carrier routes, services, and package limits.')

function values(input = [], normalize = normalizeText) {
  if (!Array.isArray(input) || input.length > 250 ||
      input.some((item) => typeof item !== 'string' || !item.trim() || item.trim().length > 120)) throw invalid()
  return [...new Set(input.map(normalize))]
}

export function validateCarrierCapabilities(input) {
  if (input === null) return null
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid()
  const allowed = ['shipmentTypes', 'originCountries', 'destinationCountries', 'services', 'maximumWeightKg',
    'maximumDimensions', 'restrictedProductCategories']
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw invalid()
  const shipmentTypes = values(input.shipmentTypes, normalizeShipmentType)
  const originCountries = values(input.originCountries, (code) => normalizeCountry(code, 'Origin country'))
  const destinationCountries = values(input.destinationCountries, (code) => normalizeCountry(code, 'Destination country'))
  const maximumWeightKg = input.maximumWeightKg ?? null
  if (maximumWeightKg !== null && (typeof maximumWeightKg !== 'number' || !(maximumWeightKg > 0 && maximumWeightKg <= 500))) throw invalid()
  return { shipmentTypes, originCountries, destinationCountries, services: values(input.services), maximumWeightKg,
    maximumDimensions: input.maximumDimensions == null ? null : validateDimensions(input.maximumDimensions),
    restrictedProductCategories: values(input.restrictedProductCategories) }
}

export function carrierRejection(carrier, shipment, serviceName) {
  const policy = carrier.shippingCapabilities
  if (!policy) return null
  if (!policy.shipmentTypes.includes('DOMESTIC')) return 'unsupported_shipment_type'
  if (policy.originCountries.length && !policy.originCountries.includes(shipment.senderCountryCode)) return 'unsupported_origin'
  if (policy.destinationCountries.length && !policy.destinationCountries.includes(shipment.receiverCountryCode)) return 'unsupported_destination'
  if (policy.maximumWeightKg != null && shipment.weightKg > policy.maximumWeightKg) return 'unsupported_weight'
  if (policy.maximumDimensions && dimensionFields.some((key) => shipment.dimensions[key] > policy.maximumDimensions[key])) return 'unsupported_dimensions'
  if (policy.restrictedProductCategories.includes(normalizeText(shipment.productCategory ?? ''))) return 'restricted_product'
  if (serviceName && policy.services.length && !policy.services.includes(normalizeText(serviceName))) return 'unsupported_service'
  return null
}

export function requireAvailableServices(rejections) {
  const reasons = rejections.map(({ reason }) => reason)
  if (reasons.includes('restricted_product')) {
    throw new HttpError(409, 'RESTRICTED_PRODUCT', 'The available carriers restrict this product category.')
  }
  const routeReasons = ['unsupported_origin', 'unsupported_destination', 'unsupported_shipment_type']
  if (reasons.length && reasons.every((reason) => routeReasons.includes(reason))) {
    throw new HttpError(409, 'UNSUPPORTED_DESTINATION', 'No assigned carrier supports this shipment type or destination country.')
  }
  throw new HttpError(409, 'NO_AVAILABLE_CARRIER_SERVICES', 'No assigned carrier service supports this route, weight and package size.')
}
