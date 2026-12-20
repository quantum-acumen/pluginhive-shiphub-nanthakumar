import { HttpError } from '../errors.js'
import { dimensionFields, normalizeCountry, normalizeShipmentType, validateDimensions } from './shipmentDetails.js'

export const customsRequirements = ['incoterm', 'senderTaxId', 'receiverTaxId', 'customsReference']
export const documentTypes = ['commercial-invoice', 'customs-declaration']
const normalizeText = (value) => value.trim().toLowerCase()
const invalid = () => new HttpError(400, 'INVALID_CARRIER_CAPABILITIES', 'Check carrier routes, services, package limits and destination customs requirements.')

function values(input = [], normalize = normalizeText) {
  if (!Array.isArray(input) || input.length > 250 ||
      input.some((item) => typeof item !== 'string' || !item.trim() || item.trim().length > 120)) throw invalid()
  return [...new Set(input.map(normalize))]
}

export function validateCarrierCapabilities(input) {
  if (input === null) return null
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid()
  const allowed = ['shipmentTypes', 'originCountries', 'destinationCountries', 'services', 'maximumWeightKg',
    'maximumDimensions', 'restrictedProductCategories', 'restrictedHsPrefixes', 'destinationRules']
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw invalid()
  const shipmentTypes = values(input.shipmentTypes, normalizeShipmentType)
  const originCountries = values(input.originCountries, (code) => normalizeCountry(code, 'Origin country'))
  const destinationCountries = values(input.destinationCountries, (code) => normalizeCountry(code, 'Destination country'))
  if (shipmentTypes.includes('INTERNATIONAL') && (!originCountries.length || !destinationCountries.length)) {
    throw new HttpError(400, 'INVALID_CARRIER_CAPABILITIES', 'International carriers require explicit origin and destination countries.')
  }
  const maximumWeightKg = input.maximumWeightKg ?? null
  if (maximumWeightKg !== null && (typeof maximumWeightKg !== 'number' || !(maximumWeightKg > 0 && maximumWeightKg <= 500))) throw invalid()
  const restrictedHsPrefixes = values(input.restrictedHsPrefixes)
  if (restrictedHsPrefixes.some((prefix) => !/^\d{2,10}$/.test(prefix))) throw invalid()
  const rules = input.destinationRules ?? {}
  if (typeof rules !== 'object' || Array.isArray(rules)) throw invalid()
  const destinationRules = Object.fromEntries(Object.entries(rules).map(([country, rule]) => {
    const code = normalizeCountry(country, 'Customs destination')
    if (!destinationCountries.includes(code) || !rule || typeof rule !== 'object' ||
        Object.keys(rule).some((key) => !['requiredFields', 'documents'].includes(key))) throw invalid()
    const requiredFields = values(rule.requiredFields, (field) => field)
    const documents = values(rule.documents)
    if (requiredFields.some((field) => !customsRequirements.includes(field)) ||
        documents.some((type) => !documentTypes.includes(type))) throw invalid()
    return [code, { requiredFields, documents }]
  }))
  return { shipmentTypes, originCountries, destinationCountries, services: values(input.services), maximumWeightKg,
    maximumDimensions: input.maximumDimensions == null ? null : validateDimensions(input.maximumDimensions),
    restrictedProductCategories: values(input.restrictedProductCategories), restrictedHsPrefixes, destinationRules }
}

export function destinationRule(carrier, shipment) {
  return shipment.shipmentType === 'INTERNATIONAL'
    ? carrier.shippingCapabilities?.destinationRules?.[shipment.receiverCountryCode] ?? {}
    : {}
}

export function carrierRejection(carrier, shipment, serviceName) {
  const policy = carrier.shippingCapabilities
  if (!policy) return shipment.shipmentType === 'INTERNATIONAL' ? 'unsupported_shipment_type' : null
  if (!policy.shipmentTypes.includes(shipment.shipmentType ?? 'DOMESTIC')) return 'unsupported_shipment_type'
  if (policy.originCountries.length && !policy.originCountries.includes(shipment.senderCountryCode)) return 'unsupported_origin'
  if (policy.destinationCountries.length && !policy.destinationCountries.includes(shipment.receiverCountryCode)) return 'unsupported_destination'
  if (policy.maximumWeightKg != null && shipment.weightKg > policy.maximumWeightKg) return 'unsupported_weight'
  if (policy.maximumDimensions && dimensionFields.some((key) => shipment.dimensions[key] > policy.maximumDimensions[key])) return 'unsupported_dimensions'
  if (policy.restrictedProductCategories.includes(normalizeText(shipment.productCategory ?? '')) ||
      policy.restrictedHsPrefixes.some((prefix) => shipment.customs?.hsCode.startsWith(prefix))) return 'restricted_product'
  if (destinationRule(carrier, shipment).requiredFields?.some((field) => !shipment.customs?.[field])) return 'customs_details_required'
  if (serviceName && policy.services.length && !policy.services.includes(normalizeText(serviceName))) return 'unsupported_service'
  return null
}

export function requireAvailableServices(rejections) {
  const reasons = rejections.map(({ reason }) => reason)
  if (reasons.includes('customs_details_required')) {
    throw new HttpError(409, 'CUSTOMS_DETAILS_REQUIRED', 'Complete the Incoterm or customs and tax IDs required by the carrier for this destination.')
  }
  if (reasons.includes('restricted_product')) {
    throw new HttpError(409, 'RESTRICTED_PRODUCT', 'The available carriers restrict this product category or HS code.')
  }
  const routeReasons = ['unsupported_origin', 'unsupported_destination', 'unsupported_shipment_type']
  if (reasons.length && reasons.every((reason) => routeReasons.includes(reason))) {
    throw new HttpError(409, 'UNSUPPORTED_DESTINATION', 'No assigned carrier supports this shipment type or destination country.')
  }
  throw new HttpError(409, 'NO_AVAILABLE_CARRIER_SERVICES', 'No assigned carrier service supports this route, weight and package size.')
}
