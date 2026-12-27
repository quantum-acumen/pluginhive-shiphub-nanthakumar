//common utility function to validate date strings in YYYY-MM-DD format

import { createHash } from 'node:crypto';
import { legacyNumericIdPattern, referenceIdPattern } from './regex.js'
import { HttpError } from '../errors.js'
import mongoose from 'mongoose'


export function isValidDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value
}

export function userResponse(user) {
  return {
    id: String(user._id ?? user.id),
    name: user.name,
    email: user.email,
    role: user.role,
    sellerId: user.sellerId ?? null,
  }
}

export function invalidCredentials() {
  return new HttpError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.')
}

export function requestHash(order) {
  return createHash('sha256').update(JSON.stringify(order)).digest('hex')
}

export function toOrderResponse(order, { includeShipmentDetails = true } = {}) {
  const selectedRate =
    typeof order.selectedRate?.rateId === 'string' && order.selectedRate.rateId.trim()
      ? order.selectedRate
      : null
  return {
    id: String(order._id ?? order.id),
    orderNumber: order.orderNumber,
    source: order.source ?? 'manual',
    ...(order.integration?.externalOrderId ? {
      externalOrderId: order.integration.externalOrderId,
      externalStoreId: order.integration.storeId,
      platform: order.integration.platform,
    } : {}),
    customerName: order.customerName,
    ...(order.productName ? { productName: order.productName } : {}),
    ...(order.productCategory ? { productCategory: order.productCategory } : {}),
    ...(order.shipmentType ? {
      shipmentType: order.shipmentType,
      senderCountryCode: order.senderCountryCode,
      receiverCountryCode: order.receiverCountryCode,
      ...(includeShipmentDetails ? {
        senderAddress: order.senderAddress,
        receiverAddress: order.receiverAddress,
        customs: order.customs,
        dimensions: order.dimensions,
      } : {}),
      productId: order.productId,
      productQuantity: order.productQuantity,
    } : {}),
    origin: order.origin,
    destination: order.destination,
    status: order.status,
    shipmentDate: new Date(order.shipmentDate).toISOString().slice(0, 10),
    estimatedDelivery: new Date(order.estimatedDelivery).toISOString().slice(0, 10),
    packageCount: order.packageCount,
    weightKg: order.weightKg,
    sellerId: order.sellerId,
    shippingLabelGenerated: Boolean(order.generatedLabel || order.shippingLabelGenerated),
    selectedRate: selectedRate
      ? {
        ...selectedRate,
        selectedAt: selectedRate.selectedAt
          ? new Date(selectedRate.selectedAt).toISOString()
          : null,
      }
      : null,
    createdAt: new Date(order.createdAt).toISOString(),
  }
}

export function replayResult(order, hash, sellerId) {
  if (order.shipmentType && order.sellerId !== sellerId) {
    throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'This idempotency key is no longer available for this order.')
  }
  // Order Step 12A -> A reused key with different create details raises IDEMPOTENCY_CONFLICT.
  if (order.requestHash !== hash) {
    throw new HttpError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This idempotency key was already used with different order details.',
    )
  }
  // Order Step 12B -> A match returns the current stored order. Structured orders also require the current seller to match.
  return { order: toOrderResponse(order), replayed: true }
}


export function validateId(id) {
  if (
    typeof id !== 'string' ||
    (!referenceIdPattern.test(id) && !legacyNumericIdPattern.test(id))
  ) {
    throw new HttpError(400, 'INVALID_ID', 'ID must be a UUID or positive integer.')
  }
}

export function validateOrderId(id) {
  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
  }
}

export function orderStatusForShipment(shipmentStatus) {
  // Delivery Step 03 -> Map the completed shipment to the Delivered order status.
  if (shipmentStatus === 'Delivered') return 'Delivered'
  if (shipmentStatus === 'Cancelled') return 'Cancelled'
  if (shipmentStatus === 'PickedUp' || shipmentStatus === 'InTransit' ||
    shipmentStatus === 'OutForDelivery' || shipmentStatus === 'Exception') {
    return 'In Transit'
  }
  return null
}

export function toManifestDocument(shipment) {
  return {
    manifestReference: shipment.manifestReference,
    createdAt: shipment.manifestCreatedAt,
    trackingNumber: shipment.trackingNumber,
    carrierCode: shipment.carrierCode,
  }
}

export function toResponse(shipment) {
  if (!shipment) return null
  return {
    id: String(shipment._id ?? shipment.id),
    orderId: String(shipment.orderId),
    sellerId: String(shipment.sellerId),
    carrierCode: shipment.carrierCode,
    carrierName: shipment.carrierName,
    serviceName: shipment.serviceName,
    rateId: shipment.rateId,
    price: shipment.price,
    currency: shipment.currency,
    trackingNumber: shipment.trackingNumber,
    labelReference: shipment.labelReference,
    manifestReference: shipment.manifestReference ?? null,
    ...(shipment.customsDocuments?.length ? { customsDocuments: shipment.customsDocuments.map(({ type, title }) => ({ type, title })) } : {}),
    manifestCreatedAt: shipment.manifestCreatedAt
      ? new Date(shipment.manifestCreatedAt).toISOString()
      : null,
    status: shipment.status,
    events: (shipment.events ?? []).map((event) => ({
      eventId: event.eventId,
      eventType: event.eventType,
      status: event.status,
      occurredAt: new Date(event.occurredAt).toISOString(),
      message: event.message ?? null,
      ...(event.historical ? { historical: true } : {}),
    })),
    createdAt: new Date(shipment.createdAt).toISOString(),
    updatedAt: new Date(shipment.updatedAt).toISOString(),
  }
}
