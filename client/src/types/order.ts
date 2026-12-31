export const SHIPMENT_STATUSES = ['LabelCreated', 'Manifested', 'PickedUp', 'InTransit', 'OutForDelivery', 'Delivered', 'Exception', 'Cancelled'] as const

export interface OrderFilters {
  status?: OrderStatus
  shipmentStatus?: ShipmentStatus
  source?: OrderSource
}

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

export interface ShippingAddress {
  locality?: string | null
  name: string
  street: string
  street2?: string | null
  city: string
  region?: string
  postalCode?: string
  countryCode: string
}

interface StructuredShipment {
  senderAddress?: ShippingAddress | null
  receiverAddress?: ShippingAddress | null
  productId?: string
  productQuantity?: number
  dimensions?: PackageDimensions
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
    chargeableWeightKg?: number
    volumetricWeightKg?: number
    total: number
  } | null
}

export type ShipmentStatus = typeof SHIPMENT_STATUSES[number]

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
  'id' | 'orderNumber' | 'customerName' | 'origin' | 'destination' | 'status' | 'shipmentDate' | 'estimatedDelivery' | 'shipmentType'
  | 'source' | 'shippingLabelGenerated'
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
