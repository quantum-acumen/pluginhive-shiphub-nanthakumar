export const ORDER_STATUSES = [
  'Pending',
  'In Transit',
  'Delivered',
  'Cancelled',
] as const
export type OrderStatus = (typeof ORDER_STATUSES)[number]

export interface PackageDimensions {
  lengthCm: number
  widthCm: number
  heightCm: number
}

export type ShipmentType = 'DOMESTIC' | 'INTERNATIONAL'
export type CustomsDocumentType = 'commercial-invoice' | 'customs-declaration'

export interface ShippingAddress {
  name: string
  street: string
  city: string
  region?: string
  postalCode?: string
  countryCode: string
}

export interface CustomsDeclaration {
  description: string
  hsCode: string
  countryOfOrigin: string
  declaredValue: number
  currency: string
  purpose: string
  incoterm?: string
  senderTaxId?: string
  receiverTaxId?: string
  customsReference?: string
}

interface StructuredShipment {
  senderAddress?: ShippingAddress | null
  receiverAddress?: ShippingAddress | null
  productId?: string
  productQuantity?: number
  dimensions?: PackageDimensions
  customs?: CustomsDeclaration | null
}

export interface CarrierRate {
  rateId: string
  carrierCode: string
  carrierName: string
  serviceName: string
  price: number
  currency: string
  estimatedDeliveryDays: number
  dimensions?: PackageDimensions
  selectedAt?: string
  pricingBreakdown?: {
    configurationId?: string
    revision?: number
    zone?: string
    pricingType?: 'linear' | 'slab'
    baseRate: number
    surcharge?: number | null
    customsProcessingFee?: number | null
    estimatedDutiesAndTaxes?: number | null
    chargeableWeightKg?: number
    volumetricWeightKg?: number
    total: number
  } | null
}

export type ShipmentStatus =
  | 'Manifested'
  | 'LabelCreated'
  | 'PickedUp'
  | 'InTransit'
  | 'OutForDelivery'
  | 'Delivered'
  | 'Exception'
  | 'Cancelled'

export interface ShipmentEvent {
  eventId: string
  eventType: string
  status: ShipmentStatus
  occurredAt: string
  message: string | null
  historical?: boolean
}

export interface ShippingShipment {
  id: string
  orderId: string
  carrierCode: string
  carrierName: string
  serviceName: string
  rateId: string
  price: number
  currency: string
  trackingNumber: string
  labelReference: string
  customsDocuments?: { type: CustomsDocumentType; title: string }[]
  manifestReference: string | null
  manifestCreatedAt: string | null
  status: ShipmentStatus
  events: ShipmentEvent[]
  createdAt: string
  updatedAt: string
}

export type OrderSource = 'manual' | 'import' | 'external'

export interface ShippingOrder extends StructuredShipment {
  shipmentType?: ShipmentType | null
  productName?: string
  senderCountryCode?: string
  receiverCountryCode?: string
  id: string
  orderNumber: string
  source?: OrderSource
  customerName: string
  productCategory?: string
  origin: string
  destination: string
  status: OrderStatus
  shipmentDate: string
  estimatedDelivery: string
  packageCount: number
  weightKg: number
  sellerId: string
  selectedRate: CarrierRate | null
  shippingLabelGenerated?: boolean
  createdAt: string
}

export type OrderListRow = Pick<ShippingOrder,
  'id' | 'orderNumber' | 'customerName' | 'origin' | 'destination' | 'status' | 'shipmentDate' | 'estimatedDelivery' | 'shipmentType' | 'source'
> & {
  productName?: string
  shipmentStatus?: ShipmentStatus | null
  carrierName?: string | null
  trackingNumber?: string | null
}

export interface CreateOrderInput extends StructuredShipment {
  productName?: string
  productCategory?: string | null
  customerName: string
  origin: string
  destination: string
  shipmentDate: string
  estimatedDelivery: string
  packageCount: number
  weightKg: number
}
