import countryCodes from '../constants/countries.json' with { type: 'json' }
import { HttpError } from '../errors.js'
import { isCurrencyAmount, rateCurrencies } from './rateMoney.js'

const countries = new Set(countryCodes)
export const shipmentTypes = ['DOMESTIC', 'INTERNATIONAL']
export const dimensionFields = ['lengthCm', 'widthCm', 'heightCm']
const purposes = ['SALE', 'GIFT', 'SAMPLE', 'RETURN', 'PERSONAL']
const postalPatterns = new Map([
  ['US', /^\d{5}(?:-\d{4})?$/],
  ['CA', /^[A-Z]\d[A-Z] ?\d[A-Z]\d$/i],
  ['IN', /^[1-9]\d{5}$/],
  ['AU', /^\d{4}$/],
])
const incoterms = ['EXW', 'FCA', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP', 'FAS', 'FOB', 'CFR', 'CIF']
const object = (value) => value && typeof value === 'object' && !Array.isArray(value)
const clean = (value) => typeof value === 'string' ? value.trim() : ''
const text = (value, max) => clean(value).length > 0 && clean(value).length <= max && ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)

export function normalizeCountry(value, label) {
  const code = clean(value).toUpperCase()
  if (!countries.has(code)) throw new HttpError(400, 'INVALID_COUNTRY', `${label} must be a valid two-letter country code.`)
  return code
}

export function normalizeShipmentType(value) {
  if (!shipmentTypes.includes(value)) throw new HttpError(400, 'INVALID_SHIPMENT_TYPE', 'Shipment type must be DOMESTIC or INTERNATIONAL.')
  return value
}

export function determineShipmentType(senderCountryCode, receiverCountryCode) {
  return senderCountryCode === receiverCountryCode ? 'DOMESTIC' : 'INTERNATIONAL'
}

export function validateDimensions(input) {
  if (!object(input) || Object.keys(input).some((field) => !dimensionFields.includes(field)) ||
      !dimensionFields.every((field) => typeof input[field] === 'number' && input[field] > 0 && input[field] <= 300)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Enter length, width and height greater than 0 and no more than 300 cm.')
  }
  return Object.fromEntries(dimensionFields.map((field) => [field, input[field]]))
}

function address(input, label) {
  if (!object(input)) throw new HttpError(400, 'INVALID_ADDRESS', `${label} address is required.`)
  const countryCode = normalizeCountry(input.countryCode, `${label} country`)
  const fields = { name: 120, street: 150, city: 120, region: 120, postalCode: 20 }
  const optional = ['region', 'postalCode']
  if (Object.keys(input).some((key) => key !== 'countryCode' && !Object.hasOwn(fields, key)) ||
      !Object.entries(fields).every(([key, max]) => optional.includes(key) && (input[key] == null || input[key] === '') || text(input[key], max))) {
    throw new HttpError(400, 'INVALID_ADDRESS', `Check the ${label.toLowerCase()} address. Name, street and city are required.`)
  }
  const postalPattern = postalPatterns.get(countryCode)
  if (postalPattern && (!clean(input.region) || !postalPattern.test(clean(input.postalCode)))) {
    throw new HttpError(400, 'INVALID_ADDRESS', `${label} state/province and a valid postal code are required for ${countryCode}.`)
  }
  return { countryCode, ...Object.fromEntries(Object.keys(fields).map((key) => [key, clean(input[key])])) }
}

export function validateCustoms(input, productQuantity) {
  // International Shipment Step 01 -> Validate and normalize the customs declaration before saving or quoting.
  if (!object(input)) throw new HttpError(400, 'CUSTOMS_REQUIRED', 'International shipments require a customs declaration.')
  const { description, hsCode, countryOfOrigin, declaredValue } = input
  const currency = clean(input.currency).toUpperCase()
  const purpose = clean(input.purpose).toUpperCase()
  const incoterm = clean(input.incoterm).toUpperCase()
  if (!text(description, 250) || !rateCurrencies.includes(currency) ||
      !isCurrencyAmount(declaredValue, currency) || declaredValue <= 0 || !purposes.includes(purpose) ||
      !Number.isSafeInteger(productQuantity) || productQuantity < 1) {
    throw new HttpError(400, 'INVALID_CUSTOMS', 'Enter a product description, quantity, positive total declared value, valid currency and shipment purpose.')
  }
  if (!/^\d{6,10}$/.test(clean(hsCode))) {
    throw new HttpError(400, 'INVALID_HS_CODE', 'Enter an HS code with 6 to 10 digits.')
  }
  if (incoterm && !incoterms.includes(incoterm)) {
    throw new HttpError(400, 'INVALID_INCOTERM', 'Select a valid Incoterm.')
  }
  const identifiers = {}
  for (const field of ['senderTaxId', 'receiverTaxId', 'customsReference']) {
    if (input[field] == null || input[field] === '') continue
    if (!text(input[field], 80)) throw new HttpError(400, 'INVALID_CUSTOMS_ID', 'Customs and tax identifiers must be at most 80 characters.')
    identifiers[field] = clean(input[field])
  }
  return { description: clean(description), hsCode: clean(hsCode), countryOfOrigin: normalizeCountry(countryOfOrigin, 'Country of origin'),
    declaredValue, currency, purpose, ...(incoterm ? { incoterm } : {}), ...identifiers }
}

export const structuredOrderFields = ['senderAddress', 'receiverAddress', 'productId', 'productQuantity', 'dimensions', 'customs']

export function validateShipmentDetails(input, { allowMissingCustoms = false } = {}) {
  if (!structuredOrderFields.some((field) => Object.hasOwn(input, field))) return {}
  // Order Creation Step 01 -> Validate sender and receiver addresses in validateShipmentDetails.
  const senderAddress = address(input.senderAddress, 'Sender')
  const receiverAddress = address(input.receiverAddress, 'Receiver')
  const { countryCode: senderCountryCode } = senderAddress
  const { countryCode: receiverCountryCode } = receiverAddress
  // Order Creation Step 02 -> Derive the shipment type from normalized country codes.
  const shipmentType = determineShipmentType(senderCountryCode, receiverCountryCode)
  const { productId, productQuantity } = input
  if (typeof productId !== 'string' || !/^[a-f0-9]{24}$/i.test(productId)) {
    throw new HttpError(400, 'PRODUCT_REQUIRED', 'Select a product from the seller’s catalog.')
  }
  if (!Number.isSafeInteger(productQuantity) || productQuantity < 1 || productQuantity > 2147483647) {
    throw new HttpError(400, 'INVALID_PRODUCT_QUANTITY', 'Enter a positive whole-number product quantity.')
  }
  // New orders can be saved as drafts. Quoting and labelling still validate the declaration.
  const needsDeclaration = shipmentType === 'INTERNATIONAL' && (!allowMissingCustoms || input.customs != null)
  return {
    senderAddress, receiverAddress, senderCountryCode, receiverCountryCode, shipmentType,
    productId: productId.toLowerCase(), productQuantity, dimensions: validateDimensions(input.dimensions),
    customs: needsDeclaration ? validateCustoms(input.customs, productQuantity) : null,
  }
}
