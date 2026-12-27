import {isValidDate} from "./commons.js";
import { HttpError } from '../errors.js'
import { validateSellerBusinessCategories } from '../services/sellerBusinessCategories.js'
import {
  emailPattern,
  legacyNumericIdPattern,
  referenceIdPattern,
} from './regex.js'

import { normalizeShipmentType, structuredOrderFields, validateShipmentDetails } from '../services/shipmentDetails.js'

import { validateCarrierCapabilities } from '../services/carrierCapabilities.js'

const stringFields = ['customerName', 'origin', 'destination'];

const orderFields = new Set([
  ...stringFields,
  ...structuredOrderFields,
  'productName',
  'productCategory',
  'shipmentDate',
  'estimatedDelivery',
  'packageCount',
  'weightKg',
]);

const orderStatuses = new Set(['Pending', 'In Transit', 'Delivered', 'Cancelled']);


export  function validateOrderStatusInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.')
  }

  const errors = []
  const unknownFields = Object.keys(input).filter((field) => field !== 'status')
  if (unknownFields.length) {
    errors.push(`Unsupported fields: ${unknownFields.join(', ')}.`)
  }
  if (!orderStatuses.has(input.status)) {
    errors.push('status must be Pending, In Transit, Delivered, or Cancelled.')
  }
  if (errors.length) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Order status is invalid.', errors)
  }
  return input.status
}



// Order Step 09.1 -> Reject malformed keys before the database lookup. REST callers can omit the header.
export function validateIdempotencyKey(key) {
  if (key === undefined) return
  if (
    typeof key !== 'string' ||
    key.length < 1 ||
    key.length > 128 ||
    !/^[\w.-]+$/.test(key)
  ) {
    throw new HttpError(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key must be 1-128 letters, numbers, dots, underscores or hyphens.',
    )
  }
}



export function validateOrderInput(input, options) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.')
  }

  const errors = []
  const unknownFields = Object.keys(input).filter((field) => !orderFields.has(field))
  if (unknownFields.length) {
    errors.push(`Unsupported fields: ${unknownFields.join(', ')}.`)
  }

  for (const field of stringFields) {
    if (typeof input[field] !== 'string' || !input[field].trim()) {
      errors.push(`${field} is required and must be a non-empty string.`)
    } else if (input[field].trim().length > 120) {
      errors.push(`${field} must be 120 characters or fewer.`)
    }
  }
  if (input.productName !== undefined &&
      (typeof input.productName !== 'string' || !input.productName.trim() || input.productName.trim().length > 120)) {
    errors.push('productName must be a non-empty string of at most 120 characters.')
  }
  if (input.productCategory != null &&
      (typeof input.productCategory !== 'string' || !input.productCategory.trim() || input.productCategory.trim().length > 120 ||
        [...input.productCategory.trim()].some((character) => character.charCodeAt(0) < 32))) {
    errors.push('productCategory must be a non-empty string of at most 120 characters.')
  }

  for (const field of ['shipmentDate', 'estimatedDelivery']) {
    if (!isValidDate(input[field])) {
      errors.push(`${field} must be a valid date in YYYY-MM-DD format.`)
    }
  }

  if (!Number.isSafeInteger(input.packageCount) || input.packageCount < 1) {
    errors.push('packageCount must be a positive integer.')
  }
  if (
    typeof input.weightKg !== 'number' ||
    !Number.isFinite(input.weightKg) ||
    input.weightKg < 0.01
  ) {
    errors.push('weightKg must be at least 0.01.')
  }
  if (
    isValidDate(input.shipmentDate) &&
    isValidDate(input.estimatedDelivery) &&
    input.estimatedDelivery < input.shipmentDate
  ) {
    errors.push('estimatedDelivery cannot be before shipmentDate.')
  }

  if (errors.length) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Order details are invalid.', errors)
  }

  const shipment = validateShipmentDetails(input, options)
  if (shipment.shipmentType && (input.weightKg > 500 || input.packageCount > 1000)) {
    throw new HttpError(400, 'INVALID_PACKAGE', 'Enter a maximum total weight of 500 kg and no more than 1000 packages.')
  }
  return {
    customerName: input.customerName.trim(),
    ...(input.productName === undefined ? {} : { productName: input.productName.trim() }),
    ...(input.productCategory === undefined ? {} : { productCategory: input.productCategory?.trim() ?? null }),
    origin: shipment.senderAddress?.city ?? input.origin.trim(),
    destination: shipment.receiverAddress?.city ?? input.destination.trim(),
    shipmentDate: new Date(`${input.shipmentDate}T00:00:00.000Z`),
    estimatedDelivery: new Date(`${input.estimatedDelivery}T00:00:00.000Z`),
    packageCount: input.packageCount,
    weightKg: input.weightKg,
    ...shipment,
  }
}

function assertObject(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.')
  }
}

const trackingPlaceholder = '{trackingNumber}'

function validTrackingTemplate(value) {
  if (typeof value !== 'string' || value.length > 500 || /[\s\\]/.test(value) ||
      value.split(trackingPlaceholder).length !== 2) return false

  const placeholder = 'shiphub-tracking-placeholder'
  try {
    const url = new URL(value.replace(trackingPlaceholder, placeholder))
    return url.protocol === 'https:' && value.startsWith('https://') && !url.username && !url.password &&
      !url.host.includes(placeholder) && [url.pathname, url.search, url.hash].some((part) => part.includes(placeholder))
  } catch {
    return false
  }
}

export function validateFields(input, kind, partial = false) {
  assertObject(input)
  const allowed =
    kind === 'seller'
      ? ['name', 'email', 'address', 'carrierId', 'businessCategories', 'otherBusinessCategory']
      : ['name', 'contactEmail', 'phone', 'code', 'trackingUrlTemplate', 'isActive', 'shippingCapabilities']
  const unknown = Object.keys(input).filter((key) => !allowed.includes(key))
  if (unknown.length) {
    throw new HttpError(
      400,
      'UNKNOWN_FIELDS',
      `Unsupported field: ${unknown.join(', ')}.`,
    )
  }
  if (partial && Object.keys(input).length === 0) {
    throw new HttpError(400, 'EMPTY_UPDATE', 'Provide at least one field to update.')
  }

  const output = {}
  const errors = []
  if (kind === 'seller' && (Object.hasOwn(input, 'businessCategories') || Object.hasOwn(input, 'otherBusinessCategory'))) {
    Object.assign(output, validateSellerBusinessCategories(input))
  }
  for (const field of allowed) {
    if (!Object.hasOwn(input, field)) {
      if (!partial && ['name', 'email', 'code', 'trackingUrlTemplate'].includes(field)) {
        errors.push(`${field} is required.`)
      }
      continue
    }

    const value = input[field]
    if (field === 'name') {
      if (typeof value !== 'string' || !value.trim() || value.trim().length > 120) {
        errors.push('name must be a non-empty string of at most 120 characters.')
      } else {
        output.name = value.trim()
      }
    } else if (field === 'email' || field === 'contactEmail') {
      if (value === null && field === 'contactEmail') {
        output.contactEmail = null
      } else if (
        typeof value !== 'string' ||
        value.length > 254 ||
        !emailPattern.test(value.trim())
      ) {
        errors.push(`${field} must be a valid email address.`)
      } else {
        output[field] = value.trim().toLowerCase()
      }
    } else if (field === 'address' || field === 'phone') {
      if (value !== null && typeof value !== 'string') {
        errors.push(`${field} must be a string or null.`)
      } else if (typeof value === 'string' && value.trim().length > (field === 'phone' ? 40 : 500)) {
        errors.push(`${field} must be ${field === 'phone' ? 40 : 500} characters or fewer.`)
      } else {
        output[field] = typeof value === 'string' ? value.trim() : null
      }
    } else if (field === 'shippingCapabilities') {
      output.shippingCapabilities = validateCarrierCapabilities(value)
    } else if (field === 'isActive') {
      if (typeof value !== 'boolean') errors.push('isActive must be a boolean.')
      else output.isActive = value
    } else if (field === 'code') {
      if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,29}$/i.test(value.trim())) {
        errors.push('code must be 1 to 30 characters using letters, numbers, hyphens or underscores, starting with a letter or number.')
      } else {
        output.code = value.trim().toLowerCase()
      }
    } else if (field === 'trackingUrlTemplate') {
      const template = typeof value === 'string' ? value.trim() : value
      if (!validTrackingTemplate(template)) {
        errors.push('trackingUrlTemplate must be an HTTPS URL of at most 500 characters containing one {trackingNumber} placeholder.')
      } else {
        output.trackingUrlTemplate = template
      }
    } else if (field === 'carrierId') {
      if (value === null) {
        output.carrierId = null
      } else if (
        typeof value !== 'string' ||
        (!referenceIdPattern.test(value) && !legacyNumericIdPattern.test(value))
      ) {
        errors.push('carrierId must be a UUID, positive integer, or null.')
      } else {
        output.carrierId = value
      }
    }
  }

  if (errors.length) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Reference data is invalid.', errors)
  }
  return output
}

export function parseOrderListQuery(query) {
  const page = query.page === undefined ? 1 : Number(query.page)
  const pageSize = query.pageSize === undefined ? 10 : Number(query.pageSize)
  let customerName = ''
  if (!Number.isInteger(page) || page < 1) {
    throw new HttpError(400, 'INVALID_PAGINATION', 'page must be a positive integer.')
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new HttpError(
      400,
      'INVALID_PAGINATION',
      'pageSize must be an integer between 1 and 100.',
    )
  }
  if (query.customerName !== undefined) {
    if (typeof query.customerName !== 'string' || query.customerName.length > 120) {
      throw new HttpError(
        400,
        'INVALID_SEARCH',
        'customerName search must be a string of at most 120 characters.',
      )
    }
    customerName = query.customerName.trim()
  }

  const shipmentType = query.shipmentType == null ? undefined : normalizeShipmentType(query.shipmentType)
  return { page, pageSize, customerName, ...(shipmentType ? { shipmentType } : {}) }
}

export function parseOrderSearchQuery(query) {
  function optionalText(field, maxLength) {
    const value = query[field]
    if (value === undefined) return undefined
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
      throw new HttpError(400, 'INVALID_SEARCH', `${field} must be a non-empty string of at most ${maxLength} characters.`)
    }
    return value.trim()
  }

  const { page, pageSize: limit } = parseOrderListQuery({
    page: optionalText('page', 10),
    pageSize: optionalText('limit', 3),
  })
  const status = optionalText('status', 20)
  if (status && !orderStatuses.has(status)) {
    throw new HttpError(400, 'INVALID_SEARCH', 'status must be Pending, In Transit, Delivered, or Cancelled.')
  }
  function dateRange(fromField, toField) {
    const from = query[fromField]
    const to = query[toField]
    if ((from !== undefined && !isValidDate(from)) || (to !== undefined && !isValidDate(to)) ||
        (from && to && from > to)) {
      throw new HttpError(400, 'INVALID_SEARCH', `Use YYYY-MM-DD dates and a ${fromField} on or before ${toField}.`)
    }
    const end = to ? new Date(to) : null
    if (end) end.setUTCDate(end.getUTCDate() + 1)
    return from || end ? { ...(from ? { $gte: new Date(from) } : {}), ...(end ? { $lt: end } : {}) } : undefined
  }
  const shipmentStatus = optionalText('shipmentStatus', 20)
  if (shipmentStatus && !['LabelCreated', 'Manifested', 'PickedUp', 'InTransit', 'OutForDelivery', 'Delivered', 'Exception', 'Cancelled'].includes(shipmentStatus)) {
    throw new HttpError(400, 'INVALID_SEARCH', 'Select a valid shipment status.')
  }
  const source = optionalText('source', 20)
  if (source && !['manual', 'import', 'external'].includes(source)) {
    throw new HttpError(400, 'INVALID_SEARCH', 'Select a valid order source.')
  }
  const sort = optionalText('sort', 20)
  if (sort && !['shipmentNewest', 'shipmentOldest', 'createdNewest', 'createdOldest'].includes(sort)) {
    throw new HttpError(400, 'INVALID_SEARCH', 'Select a valid order sort.')
  }
  return {
    page,
    limit,
    status,
    shipmentStatus,
    ...(source ? { source } : {}),
    ...(query.shipmentType !== undefined ? { shipmentType: normalizeShipmentType(query.shipmentType) } : {}),
    sort,
    orderId: optionalText('orderId', 120),
    carrier: optionalText('carrier', 40)?.toLowerCase(),
    service: optionalText('service', 120),
    trackingNumber: optionalText('trackingNumber', 120),
    customerName: optionalText('customerName', 120),
    productName: optionalText('productName', 120),
    text: optionalText('q', 120),
    sellerId: optionalText('sellerId', 64),
    shipmentDate: dateRange('dateFrom', 'dateTo'),
    createdAt: dateRange('createdFrom', 'createdTo'),
  }
}
