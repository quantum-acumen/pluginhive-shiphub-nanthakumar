export const unexpectedErrorMessage = 'Something went wrong. Please try again later.'
export const sessionExpiredMessage = 'Your session has expired. Please log in again.'

const statusMessages: Readonly<Partial<Record<number, string>>> = {
  400: 'Please check the entered information.',
  401: sessionExpiredMessage,
  403: 'You do not have permission to perform this action.',
  404: 'The requested resource could not be found.',
  409: 'This request conflicts with existing information.',
  422: 'Please correct the highlighted validation errors.',
  429: 'Too many requests. Please try again later.',
  500: unexpectedErrorMessage,
  503: 'The service is temporarily unavailable.',
}

const businessErrors = new Map<string, readonly [number, string?]>([
  ['INVALID_CARRIER_RATE_CONFIGURATION', [400, 'Check the service, zone, weight limits, and rate settings.']],
  ['INVALID_RATE_CURRENCY', [400, 'Select a supported ISO currency.']],
  ['INVALID_VOLUMETRIC_DIVISOR', [400, 'Enter a volumetric divisor between 1 and 1,000,000.']],
  ['INVALID_RATE_DATES', [400, 'Select valid effective dates with the end on or after the start.']],
  ['INVALID_RATE_PRICE', [400, 'Enter non-negative amounts using the selected currency’s precision.']],
  ['INVALID_WEIGHT_SLAB', [400, 'Enter at least one weight slab with a lower and upper limit within the service weight range.']],
  ['OVERLAPPING_WEIGHT_SLABS', [400, 'Weight slabs overlap. Adjust the ranges before saving.']],
  ['INVALID_COUNTRY', [400, 'Enter valid two-letter country codes for the addresses and country of origin.']],
  ['INVALID_PACKAGE', [400, 'Enter no more than 1000 packages and a total weight of 500 kg or less.']],
  ['INVALID_ADDRESS', [400, 'Check both addresses. Include the name, street, city and required state or postal code.']],
  ['INVALID_PINCODE', [400, 'Enter a valid six-digit PIN code for each Indian address.']],
  ['INVALID_ADDRESS_SEARCH', [400, 'Enter 3 to 150 characters to search for an address.']],
  ['ADDRESS_SEARCH_LIMITED', [429, 'Address search reached its usage limit. Enter the address manually.']],
  ['ADDRESS_SEARCH_NOT_CONFIGURED', [503, 'Mappls address search is not configured. Enter the address manually.']],
  ['ADDRESS_SEARCH_KEY_TYPE', [503, 'ShipHub requires a publishable Mappls World key for free-plan search. Enter the address manually.']],
  ['ADDRESS_SEARCH_KEY_REJECTED', [503, 'Mappls rejected the server key. Enter the address manually or ask an admin to check the search key.']],
  ['ADDRESS_SEARCH_UNAVAILABLE', [503, 'Address suggestions are unavailable. Enter the address manually.']],
  ['DOMESTIC_SHIPPING_ONLY', [400, 'Sender and receiver must be in the same country.']],
  ['SHIPMENT_DETAILS_REQUIRED', [400, 'Enter sender, receiver, product and package details.']],
  ['PRODUCT_REQUIRED', [400, 'Select a product from the seller’s catalog.']],
  ['PRODUCT_REASSIGNMENT_MISMATCH', [409, 'Select a product with the same name and category from the receiving seller’s catalog.']],
  ['PRODUCT_NOT_PERMITTED', [403, 'This product is available only to its assigned seller.']],
  ['INVALID_PRODUCT', [400, 'Enter a product name and category of up to 120 characters.']],
  ['INVALID_PRODUCT_QUANTITY', [400, 'Enter a positive whole-number product quantity.']],
  ['INVALID_CARRIER_CAPABILITIES', [400, 'Check the service limits and enter valid origin and destination countries .']],
  ['UNSUPPORTED_DESTINATION', [409, 'No assigned carrier supports this shipment type or destination country.']],
  ['NO_AVAILABLE_CARRIER_SERVICES', [409, 'No assigned carrier service supports this route and package.']],
  ['RESTRICTED_PRODUCT', [409, 'The available carriers restrict this product category or HS code.']],
  ['RATE_CALCULATION_FAILED', [503, 'Carrier rates could not be calculated. Try again or contact an administrator.']],
  ['INVALID_CARRIER_RESPONSE', [502, 'The carrier returned an invalid response. Try again or contact support.']],
  ['INVALID_RATE_SHIPMENT', [400, 'Check the shipment locations, weight, and package dimensions.']],
  ['DUPLICATE_CARRIER_RATE', [409, 'An active rate for this service and zone already covers these dates.']],
  ['CARRIER_RATE_CHANGED', [409, 'This rate changed. Reopen the configuration and try again.']],
  ['INVALID_SELLER_BUSINESS_CATEGORIES', [400, 'Choose valid business categories. If Other is selected, enter a new category of 1 to 80 characters.']],
  ['VALIDATION_ERROR', [400]],
  ['BAD_USER_INPUT', [400]],
  ['GRAPHQL_VALIDATION_FAILED', [400]],
  ['GRAPHQL_PARSE_FAILED', [400]],
  ['UNAUTHORIZED', [401]],
  ['UNAUTHENTICATED', [401]],
  ['FORBIDDEN', [403]],
  ['NOT_FOUND', [404]],
  ['INTERNAL_ERROR', [500]],
  ['INTERNAL_SERVER_ERROR', [500]],
  ['DATABASE_UNAVAILABLE', [503]],
  ['INVALID_CREDENTIALS', [401, 'Email or password is incorrect.']],
  ['LOGIN_UNAVAILABLE', [503, 'Sign-in is busy. Please try again later.']],
  ['WEAK_PASSWORD', [400, 'Choose a less predictable passphrase of 15 to 128 characters.']],
  ['PASSWORD_MISMATCH', [400, 'The passwords do not match.']],
  ['PASSWORD_UNCHANGED', [400, 'Choose a different password.']],
  ['DUPLICATE_USER', [409, 'An account with this email already exists.']],
  ['DUPLICATE_RECORD', [409, 'A record with these details already exists.']],
  ['INVALID_REFERENCE', [400, 'A selected record is no longer available. Refresh and try again.']],
  ['SELLER_ACCOUNT_INACTIVE', [409, 'The seller account is inactive. Ask an administrator to reactivate it.']],
  ['IDEMPOTENCY_CONFLICT', [409, 'This submission conflicts with a previous attempt. Refresh the order list and check whether the order was created.']],
  ['DUPLICATE_BULK_UPLOAD', [409, 'This file has already been uploaded. Please upload a different file.']],
  ['ORDER_LABEL_ALREADY_GENERATED', [409, 'This order cannot be edited because its shipping label has already been generated.']],
  ['ORDER_CHANGED_DURING_LABEL', [409, 'The order changed during label generation. Refresh the order and try again.']],
  ['LABEL_REQUEST_CONFLICT', [409, 'The order changed or a label is being generated. Refresh the order and try again.']],
  ['LABEL_REQUEST_IN_PROGRESS', [409, 'Complete or retry the shipping label request before cancelling this order.']],
  ['CARRIER_VOID_UNSUPPORTED', [409, 'This order already has a shipping label. The carrier does not support voiding it.']],
  ['ORDER_NOT_CANCELLABLE', [409, 'Only pending orders without shipping labels can be cancelled.']],
  ['INVALID_ORDER_TRANSITION', [409, 'This order cannot move to the selected status.']],
  ['ORDER_CANCELLED', [409, 'Cancelled orders cannot be fulfilled.']],
  ['ORDER_NOT_RATEABLE', [409, 'Carrier rates are available for pending orders.']],
  ['NO_ACTIVE_CARRIERS', [409, 'No active carriers are assigned to this seller. Contact an administrator to request access.']],
  ['NO_CARRIER_RATE_INTEGRATIONS', [409, 'The carriers assigned to this seller have no rate integration.']],
  ['NO_RATE_INTEGRATION', [409, 'This carrier has no rate integration.']],
  ['ALL_CARRIERS_UNAVAILABLE', [503, 'Carrier rates are temporarily unavailable. Please try again shortly.']],
  ['CARRIER_UNAVAILABLE', [503, 'The carrier service is temporarily unavailable.']],
  ['CARRIER_NOT_PERMITTED', [409, 'The selected carrier is no longer available. Choose another rate.']],
  ['CARRIER_INTEGRATION_UNAVAILABLE', [409, 'The selected carrier has no shipping integration. Choose another rate.']],
  ['RATE_SELECTION_REQUIRED', [409, 'Select a carrier rate before generating a shipping label.']],
  ['RATE_UNAVAILABLE', [409, 'Rate updated, please compare again.']],
  ['TRACKING_QUEUE_UNAVAILABLE', [503, 'The shipment was saved, but its tracking document is delayed. Retry the request.']],
  ['DOCUMENT_NOT_FOUND', [404, 'The shipment document is unavailable. Refresh shipment tracking and try again.']],
  ['MANIFEST_NOT_AVAILABLE', [409, 'The manifest is unavailable for the current shipment status.']],
  ['MANIFEST_REQUIRED', [409, 'Generate the manifest before marking the shipment as picked up.']],
  ['INVALID_SHIPMENT_TRANSITION', [409, 'This shipment cannot move to the selected status.']],
  ['ORDER_SEARCH_UNAVAILABLE', [503, 'Order search is temporarily unavailable.']],
  ['INVALID_SEARCH', [400, 'Check the search text, dates, and filters.']],
  ['INVALID_FILTER', [400, 'Check the selected filters.']],
])

// Reconstruct field feedback from known fields. The server's raw text never becomes UI copy.
const validationFields = new Map([
  ['customerName', 'Enter a customer name of up to 120 characters.'],
  ['origin', 'Enter an origin of up to 120 characters.'],
  ['destination', 'Enter a destination of up to 120 characters.'],
  ['productName', 'Enter a product name of up to 120 characters.'],
  ['productCategory', 'Enter a product category of up to 120 characters.'],
  ['shipmentDate', 'Enter a valid shipment date.'],
  ['estimatedDelivery', 'Enter a valid delivery date on or after the shipment date.'],
  ['packageCount', 'Enter at least one package.'],
  ['weightKg', 'Enter a weight of at least 0.01 kg.'],
  ['lengthCm', 'Enter a length greater than 0 and no more than 300 cm.'],
  ['widthCm', 'Enter a width greater than 0 and no more than 300 cm.'],
  ['heightCm', 'Enter a height greater than 0 and no more than 300 cm.'],
  ['name', 'Enter a name of up to 120 characters.'],
  ['email', 'Enter a valid email address.'],
  ['contactEmail', 'Enter a valid contact email address.'],
  ['password', 'Enter a password within the required length.'],
  ['address', 'Enter an address of up to 500 characters.'],
  ['phone', 'Enter a phone number of up to 40 characters.'],
  ['code', 'Use 1 to 30 letters, numbers, hyphens, or underscores, starting with a letter or number.'],
  ['trackingUrlTemplate', 'Enter an HTTPS tracking URL containing one {trackingNumber} placeholder.'],
  ['carrierId', 'Select a valid carrier.'],
])

export class ApiError extends Error {
  readonly code?: string
  readonly status?: number
  readonly fields: Readonly<Record<string, string>>

  constructor(message: string, { code, status, fields = {} }: {
    code?: string
    status?: number
    fields?: Record<string, string>
  } = {}) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
    this.fields = fields
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function validationErrors(details: unknown): Record<string, string> {
  if (!Array.isArray(details)) return {}
  const fields: [string, string][] = []
  for (const detail of details) {
    if (typeof detail !== 'string') continue
    const field = /^([A-Za-z][A-Za-z0-9]*) (?:must|is|cannot)\b/.exec(detail)?.[1]
    const message = field && validationFields.get(field)
    if (field && message) fields.push([field, message])
  }
  return Object.fromEntries(fields)
}

export function normalizeApiError(payload: unknown, status?: number, login = false): ApiError {
  // Error Handling Step 03 -> Read the REST error or the first GraphQL error's extensions.
  const body = record(payload)
  const graphError = Array.isArray(body?.errors) ? record(body.errors[0]) : undefined
  const error = graphError ? record(graphError.extensions) : record(body?.error)
  const code = typeof error?.code === 'string' ? error.code : undefined
  const businessError = code ? businessErrors.get(code) : undefined
  const resolvedStatus = status ?? businessError?.[0] ?? 500
  const fields = resolvedStatus === 400 || resolvedStatus === 422 ? validationErrors(error?.details) : {}

  // Error Handling Step 04 -> Choose local copy by code/status. Never render the raw response message.
  const message = businessError?.[1]
    ?? (resolvedStatus === 401 && login ? 'Check your email and password, then try again.' : statusMessages[resolvedStatus])
    ?? (resolvedStatus >= 500 ? unexpectedErrorMessage : 'The request could not be completed. Please try again.')
  return new ApiError(message, { code, status: resolvedStatus, fields })
}

export function errorMessage(cause: unknown, fallback = unexpectedErrorMessage, includeFields = false): string {
  if (!(cause instanceof ApiError)) return fallback
  if (!includeFields) return cause.message
  return [cause.message, ...new Set(Object.values(cause.fields))].join(' ')
}

export function fieldErrorsFor<T extends string>(cause: unknown, fields: readonly T[]): Partial<Record<T, string>> {
  if (!(cause instanceof ApiError)) return {}
  return Object.fromEntries(fields.flatMap((field) =>
    Object.hasOwn(cause.fields, field) ? [[field, cause.fields[field]]] : [],
  )) as Partial<Record<T, string>>
}
