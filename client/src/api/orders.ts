import type {
  CreateOrderInput,
  CustomsDocumentType,
  ShipmentType,
  CarrierRate,
  OrderListRow,
  OrderStatus, OrderSource,
  PackageDimensions,
  ShippingShipment,
  ShippingOrder,
} from '../types/order'
import { read, request } from './request'
import { graphqlQuery, graphqlRequest } from './graphql'
import { ApiError } from '../utils/errorHandler'

const ORDER_FIELDS = `
  id orderNumber customerName productName productCategory origin destination status shipmentDate shipmentType
  estimatedDelivery sellerId packageCount weightKg createdAt
  selectedRate {
    rateId carrierCode carrierName serviceName price currency
    estimatedDeliveryDays selectedAt
    dimensions { lengthCm widthCm heightCm }
    pricingBreakdown { configurationId revision zone pricingType baseRate chargeableWeightKg volumetricWeightKg total surcharge customsProcessingFee estimatedDutiesAndTaxes }
  }
`

const ORDER_DETAILS = `
  ${ORDER_FIELDS}
  senderCountryCode receiverCountryCode productId productQuantity
  senderAddress { name street city region postalCode countryCode }
  receiverAddress { name street city region postalCode countryCode }
  dimensions { lengthCm widthCm heightCm }
  customs { description hsCode countryOfOrigin declaredValue currency purpose incoterm senderTaxId receiverTaxId customsReference }
`

export interface SellerProduct { id: string; name: string; category: string }

const productsPath = (sellerId: string) => `/api/v1/products?sellerId=${encodeURIComponent(sellerId)}`

export async function getSellerProducts(sellerId: string) {
  return (await read<{ data: SellerProduct[] }>(productsPath(sellerId))).data
}

export function addSellerProduct(sellerId: string, product: Omit<SellerProduct, 'id'>) {
  return request<SellerProduct>(productsPath(sellerId), { method: 'POST', body: JSON.stringify(product) })
}

export interface OrderPage<T = ShippingOrder> {
  data: T[]
  pagination: {
    page: number
    pageSize: number
    totalRecords: number
    totalPages: number
  }
}

export async function searchOrders(text: string, page: number, pageSize: number, status?: OrderStatus, shipmentType?: ShipmentType, source?: OrderSource): Promise<OrderPage<OrderListRow>> {
  // Order Filter Step 02 -> Send the selected order status and any search term in the REST request.
  const query = new URLSearchParams({ page: String(page), limit: String(pageSize) })
  if (status) query.set('status', status)
  if (shipmentType) query.set('shipmentType', shipmentType)
  if (text) query.set('q', text)
  if (source) query.set('source', source)
  const { data, pagination } = await read<{
    data: OrderListRow[]
    pagination: Omit<OrderPage['pagination'], 'pageSize'> & { limit: number }
  }>(`/api/v1/search/orders?${query}`)
  const { limit, ...counts } = pagination
  return { data, pagination: { ...counts, pageSize: limit } }
}

export async function getDashboardOrders(page: number, pageSize: number): Promise<OrderPage<OrderListRow>> {
  const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) })
  const result = await read<OrderPage<Omit<OrderListRow, 'status'> & { orderStatus: OrderStatus }>>(
    `/api/v1/dashboard/orders?${query}`,
  )
  return { ...result, data: result.data.map(({ orderStatus, ...row }) => ({ ...row, status: orderStatus })) }
}

export function getOrders(
  page = 1,
  pageSize = 10,
  customerName = '',
  revision = 0,
): Promise<OrderPage> {
  const normalizedCustomerName = customerName.trim()
  return graphqlQuery<{ orders: OrderPage }, {
    page: number
    pageSize: number
    customerName?: string
  }>(
    `query Orders($page: Int!, $pageSize: Int!, $customerName: String) {
      orders(page: $page, pageSize: $pageSize, customerName: $customerName) {
        data { ${ORDER_FIELDS} }
        pagination { page pageSize totalRecords totalPages }
      }
    }`,
    {
      page,
      pageSize,
      ...(normalizedCustomerName ? { customerName: normalizedCustomerName } : {}),
    },
    revision,
  ).then(({ orders }) => orders)
}

export function getOrder(id: string, revision = 0): Promise<ShippingOrder> {
  return graphqlQuery<{ order: ShippingOrder | null }, { id: string }>(
    `query Order($id: ID!) { order(id: $id) { ${ORDER_DETAILS} shippingLabelGenerated } }`,
    { id },
    revision,
  ).then(({ order }) => {
    if (!order) throw new ApiError('Order not found.', { status: 404, code: 'NOT_FOUND' })
    return order
  })
}

// Order Step 04A.1 -> Put idempotencyKey in the createOrder mutation variables sent to POST /graphql.
export function createOrder(
  input: CreateOrderInput,
  idempotencyKey: string,
  sellerId?: string,
): Promise<ShippingOrder> {
  return graphqlRequest<{ createOrder: ShippingOrder }, {
    input: CreateOrderInput
    sellerId?: string
    idempotencyKey: string
  }>(
    `mutation CreateOrder($input: CreateOrderInput!, $sellerId: ID, $idempotencyKey: String) {
      createOrder(input: $input, sellerId: $sellerId, idempotencyKey: $idempotencyKey) {
        ${ORDER_DETAILS}
      }
    }`,
    { input, ...(sellerId ? { sellerId } : {}), idempotencyKey },
  ).then(({ createOrder }) => createOrder)
}

// Order Update Step 02 -> Submit the edited fields and order ID through GraphQL updateOrder.
export function updateOrder(
  id: string,
  input: CreateOrderInput,
): Promise<ShippingOrder> {
  return graphqlRequest<{ updateOrder: ShippingOrder }, {
    id: string
    input: CreateOrderInput
  }>(
    `mutation UpdateOrder($id: ID!, $input: CreateOrderInput!) {
      updateOrder(id: $id, input: $input) { ${ORDER_DETAILS} shippingLabelGenerated }
    }`,
    { id, input },
  ).then(({ updateOrder }) => updateOrder)
}

export function assignOrder(id: string, sellerId: string, productId?: string): Promise<ShippingOrder> {
  return request<ShippingOrder>(
    `/api/v1/orders/${encodeURIComponent(id)}/seller`,
    { method: 'PATCH', body: JSON.stringify({ sellerId, productId }) },
  )
}

export function deleteOrder(id: string): Promise<void> {
  return request<void>(`/api/v1/orders/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

export function updateOrderStatus(
  id: string,
  status: OrderStatus,
): Promise<ShippingOrder> {
  return graphqlRequest<{ updateOrderStatus: ShippingOrder }, {
    id: string
    status: OrderStatus
  }>(
    `mutation UpdateOrderStatus($id: ID!, $status: String!) {
      updateOrderStatus(id: $id, status: $status) { ${ORDER_FIELDS} }
    }`,
    { id, status },
  ).then(({ updateOrderStatus }) => updateOrderStatus)
}

// Rate Comparison Step 02 -> POST dimensions to /api/v1/orders/:id/rates.
export async function getCarrierRates(
  orderId: string,
  dimensions: PackageDimensions,
): Promise<{ rates: CarrierRate[]; unavailableCarriers: { carrierCode: string; serviceName?: string; reason: string }[] }> {
  const response = await request<{ data: CarrierRate[]; unavailableCarriers?: { carrierCode: string; serviceName?: string; reason: string }[] }>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/rates`,
    { method: 'POST', body: JSON.stringify({ dimensions }) },
  )
  return { rates: response.data, unavailableCarriers: response.unavailableCarriers ?? [] }
}

// Rate Selection Step 02 -> POST the quoted rate ID and dimensions to /api/v1/orders/:id/rate.
export function selectCarrierRate(
  orderId: string,
  rateId: string,
  dimensions: PackageDimensions,
  sellerId?: string,
): Promise<ShippingOrder> {
  return request<ShippingOrder>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/rate`,
    {
      method: 'POST',
      body: JSON.stringify({ rateId, dimensions, sellerId }),
    },
  )
}

export function getShipment(orderId: string): Promise<ShippingShipment | null> {
  return read<ShippingShipment | null>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/shipment`,
  )
}

// Label Print Step 02 -> Request the stored document preview through the authenticated order API.
export function getShipmentDocument(
  orderId: string,
  type: 'label' | 'manifest',
): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/shipment/documents/${type}?format=preview`,
  )
}

export function getCustomsDocument(orderId: string, type: CustomsDocumentType) {
  // International Shipment Step 03 -> Read the generated document through GET /api/v1/orders/:id/shipment/documents/:type.
  return request<{ fileName: string; html: string }>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/shipment/documents/${type}?format=preview`,
  )
}

// Label Generation Step 02 -> POST /api/v1/orders/:id/shipments/labels using the authenticated request helper.
export function createShippingLabel(
  orderId: string,
  sellerId: string
): Promise<ShippingShipment> {
  return request<ShippingShipment>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/shipments/labels`,
    { method: 'POST', body: JSON.stringify({ sellerId }) },
  )
}

// Manifest Step 02 -> POST /api/v1/orders/:id/shipments/manifest for the selected order.
export function createShipmentManifest(
  orderId: string,
): Promise<ShippingShipment> {
  return request<ShippingShipment>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/shipments/manifest`,
    { method: 'POST', body: JSON.stringify({}) },
  )
}

export interface ShipmentStatusUpdate {
  shipment: ShippingShipment
  order: ShippingOrder
  duplicate: boolean
}

// Pickup Step 02 -> PATCH /api/v1/orders/:id/shipment/status. Delivery uses the same endpoint.
export function markShipmentStatus(
  orderId: string,
  status: 'PickedUp' | 'InTransit' | 'OutForDelivery' | 'Delivered',
): Promise<ShipmentStatusUpdate> {
  return request<ShipmentStatusUpdate>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/shipment/status`,
    { method: 'PATCH', body: JSON.stringify({ status }) },
  )
}
