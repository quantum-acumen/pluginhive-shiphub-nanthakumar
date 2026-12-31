import countryCodes from '../constants/countries.json' with { type: 'json' }
import { HttpError } from '../errors.js'

const countries = new Set(countryCodes)
export const dimensionFields = ['lengthCm', 'widthCm', 'heightCm']
const postalPatterns = new Map([
  ['US', /^\d{5}(?:-\d{4})?$/],
  ['CA', /^[A-Z]\d[A-Z] ?\d[A-Z]\d$/i],
  ['IN', /^[1-9]\d{5}$/],
  ['AU', /^\d{4}$/],
])
export const isIndiaPin = (value) => typeof value === 'string' && postalPatterns.get('IN').test(value)
const object = (value) => value && typeof value === 'object' && !Array.isArray(value)
const clean = (value) => typeof value === 'string' ? value.trim() : ''
const text = (value, max) => clean(value).length > 0 && clean(value).length <= max && ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)

export function normalizeCountry(value, label) {
  const code = clean(value).toUpperCase()
  if (!countries.has(code)) throw new HttpError(400, 'INVALID_COUNTRY', `${label} must be a valid two-letter country code.`)
  return code
}

export function normalizeShipmentType(value) {
  if (value !== 'DOMESTIC') throw domesticOnly()
  return value
}

export function determineShipmentType(senderCountryCode, receiverCountryCode) {
  if (senderCountryCode !== receiverCountryCode) throw domesticOnly()
  return 'DOMESTIC'
}

function domesticOnly() {
  return new HttpError(400, 'DOMESTIC_SHIPPING_ONLY', 'ShipHub only supports shipments within the same country.')
}

export function requireDomesticShipment({ shipmentType, senderCountryCode, receiverCountryCode }) {
  if (shipmentType != null) normalizeShipmentType(shipmentType)
  if (senderCountryCode && receiverCountryCode) determineShipmentType(senderCountryCode, receiverCountryCode)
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
  const fields = { name: 120, street: 150, street2: 150, city: 120, region: 120, postalCode: 20 }
  const optional = ['region', 'postalCode', 'street2']
  if (Object.keys(input).some((key) => key !== 'countryCode' && key !== 'locality' && !Object.hasOwn(fields, key)) ||
      (input.locality != null && input.locality !== '' && !text(input.locality, 120)) ||
      !Object.entries(fields).every(([key, max]) => optional.includes(key) && (input[key] == null || input[key] === '') || text(input[key], max))) {
    throw new HttpError(400, 'INVALID_ADDRESS', `Check the ${label.toLowerCase()} address. Name, street and city are required.`)
  }
  const postalPattern = postalPatterns.get(countryCode)
  if (countryCode === 'IN' && !isIndiaPin(clean(input.postalCode))) {
    throw new HttpError(400, 'INVALID_PINCODE', `${label} requires a valid six-digit Indian PIN code.`)
  }
  if (postalPattern && (!clean(input.region) || !postalPattern.test(clean(input.postalCode)))) {
    throw new HttpError(400, 'INVALID_ADDRESS', `${label} state/province and a valid postal code are required for ${countryCode}.`)
  }
  const locality = clean(input.locality)
  return { countryCode, ...Object.fromEntries(Object.keys(fields).filter((key) => key !== 'street2' || clean(input.street2))
    .map((key) => [key, clean(input[key])])),
    ...(locality ? { locality } : {}),
  }
}

export const structuredOrderFields = ['senderAddress', 'receiverAddress', 'productId', 'productQuantity', 'dimensions']

export function validateShipmentDetails(input) {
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
  return {
    senderAddress, receiverAddress, senderCountryCode, receiverCountryCode, shipmentType,
    productId: productId.toLowerCase(), productQuantity, dimensions: validateDimensions(input.dimensions),
  }
}
