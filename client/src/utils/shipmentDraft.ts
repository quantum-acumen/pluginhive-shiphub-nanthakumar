import type { CreateOrderInput, ShipmentType } from '../types/order'

export const shipmentTypeLabel = (type?: ShipmentType | null) =>
  type === 'DOMESTIC' ? 'Domestic' : type === 'INTERNATIONAL' ? 'International' : 'Unclassified'

export const defaultPackageDimensions = { lengthCm: 30, widthCm: 20, heightCm: 10 }
export const dimensionFields = [
  ['lengthCm', 'Length (cm)'],
  ['widthCm', 'Width (cm)'],
  ['heightCm', 'Height (cm)'],
] as const
export const domesticRouteMessage = 'Sender and receiver must be in the same country.'

export function countriesDiffer(form: CreateOrderInput) {
  const sender = form.senderAddress?.countryCode.trim().toUpperCase()
  const receiver = form.receiverAddress?.countryCode.trim().toUpperCase()
  return Boolean(sender && receiver && sender !== receiver)
}

export function shipmentDraftInput(form: CreateOrderInput): CreateOrderInput {
  if (!form.senderAddress && !form.receiverAddress) return form
  // Order Creation Step 02 -> Send the addresses, product and package details to GraphQL without a client-assigned shipment type.
  return { ...form, productName: undefined, productCategory: undefined }
}

