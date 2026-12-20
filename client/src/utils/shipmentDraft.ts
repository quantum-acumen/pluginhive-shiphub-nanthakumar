import type { CreateOrderInput, ShipmentType } from '../types/order'

export const shipmentTypeLabel = (type?: ShipmentType | null) =>
  type === 'DOMESTIC' ? 'Domestic' : type === 'INTERNATIONAL' ? 'International' : 'Unclassified'

export const defaultPackageDimensions = { lengthCm: 30, widthCm: 20, heightCm: 10 }
// Order Creation Step 01 -> Derive the preview from the sender and receiver country inputs.
export function draftShipmentType(form: CreateOrderInput): ShipmentType | undefined {
  const sender = form.senderAddress?.countryCode.trim().toUpperCase() ?? ''
  const receiver = form.receiverAddress?.countryCode.trim().toUpperCase() ?? ''
  if (!/^[A-Z]{2}$/.test(sender) || !/^[A-Z]{2}$/.test(receiver)) return
  return sender === receiver ? 'DOMESTIC' : 'INTERNATIONAL'
}

export function shipmentDraftInput(form: CreateOrderInput): CreateOrderInput {
  if (!form.senderAddress && !form.receiverAddress) return form
  // Order Creation Step 02 -> Send the addresses, product and package details to GraphQL without a client-assigned shipment type.
  return { ...form, productName: undefined, productCategory: undefined,
    ...(draftShipmentType(form) === 'INTERNATIONAL' ? { customs: form.customs } : { customs: undefined }) }
}

