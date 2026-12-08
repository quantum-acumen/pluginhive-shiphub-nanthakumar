import mongoose from 'mongoose'
import { HttpError, notFound } from '../errors.js'
import { shipmentRepository } from '../repositories/shipmentRepository.js'

const transitions = {
  LabelCreated: ['PickedUp', 'InTransit', 'Cancelled'],
  PickedUp: ['InTransit', 'Exception', 'Cancelled'],
  InTransit: ['OutForDelivery', 'Delivered', 'Exception', 'Cancelled'],
  OutForDelivery: ['Delivered', 'Exception'],
  Exception: ['InTransit', 'Cancelled'],
  Delivered: [],
  Cancelled: [],
}

const eventStatuses = {
  PICKED_UP: 'PickedUp',
  IN_TRANSIT: 'InTransit',
  OUT_FOR_DELIVERY: 'OutForDelivery',
  DELIVERED: 'Delivered',
  EXCEPTION: 'Exception',
  CANCELLED: 'Cancelled',
}

function toResponse(shipment) {
  if (!shipment) return null
  return {
    id: String(shipment._id ?? shipment.id),
    orderId: String(shipment.orderId),
    carrierCode: shipment.carrierCode,
    carrierName: shipment.carrierName,
    serviceName: shipment.serviceName,
    rateId: shipment.rateId,
    price: shipment.price,
    currency: shipment.currency,
    trackingNumber: shipment.trackingNumber,
    labelReference: shipment.labelReference,
    status: shipment.status,
    events: (shipment.events ?? []).map((event) => ({
      eventId: event.eventId,
      eventType: event.eventType,
      status: event.status,
      occurredAt: new Date(event.occurredAt).toISOString(),
      message: event.message ?? null,
    })),
    createdAt: new Date(shipment.createdAt).toISOString(),
    updatedAt: new Date(shipment.updatedAt).toISOString(),
  }
}

function validateOrderId(id) {
  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
  }
}

function orderStatusForShipment(shipmentStatus) {
  if (shipmentStatus === 'Delivered') return 'Delivered'
  if (shipmentStatus === 'Cancelled') return 'Cancelled'
  if (shipmentStatus === 'PickedUp' || shipmentStatus === 'InTransit' ||
      shipmentStatus === 'OutForDelivery' || shipmentStatus === 'Exception') {
    return 'In Transit'
  }
  return null
}

export function createShipmentService({
  orderService,
  carrierClient,
  repository = shipmentRepository,
}) {
  return {
    async getShipment(orderId, sellerId) {
      validateOrderId(orderId)
      const order = await orderService.getOrder(orderId, undefined, sellerId)
      const owningSellerId = sellerId ?? order.sellerId
      return toResponse(await repository.findByOrder(order.id, owningSellerId))
    },
    async createLabel(orderId, sellerId) {
      validateOrderId(orderId)
      const order = await orderService.getOrder(orderId, undefined, sellerId)
      const owningSellerId = sellerId ?? order.sellerId
      const existing = await repository.findByOrder(order.id, owningSellerId)
      if (existing) return { shipment: toResponse(existing), replayed: true }
      if (order.status !== 'Pending' || !order.selectedRate) {
        throw new HttpError(
          409,
          'RATE_SELECTION_REQUIRED',
          'Select a carrier rate before generating a shipping label.',
        )
      }

      const label = await carrierClient.createLabel({
        orderNumber: order.orderNumber,
        rateId: order.selectedRate.rateId,
        origin: order.origin,
        destination: order.destination,
        packageCount: order.packageCount,
        weightKg: order.weightKg,
        dimensions: order.selectedRate.dimensions,
      })
      try {
        const shipment = await repository.create({
          orderId: order.id,
          sellerId: owningSellerId,
          ...order.selectedRate,
          carrierCode: label.carrierCode,
          carrierName: label.carrierName,
          serviceName: label.serviceName,
          rateId: label.rateId,
          trackingNumber: label.trackingNumber,
          labelReference: label.labelReference,
          status: 'LabelCreated',
          events: [],
        })
        return { shipment: toResponse(shipment), replayed: false }
      } catch (error) {
        if (error?.code === 11000) {
          const created = await repository.findByOrder(order.id, owningSellerId)
          if (created) return { shipment: toResponse(created), replayed: true }
        }
        throw error
      }
    },
    async processCarrierEvent(input, carrierCode) {
      if (
        !input ||
        typeof input !== 'object' ||
        typeof input.eventId !== 'string' ||
        input.eventId.length > 128 ||
        typeof input.trackingNumber !== 'string' ||
        typeof input.eventType !== 'string' ||
        !Object.hasOwn(eventStatuses, input.eventType)
      ) {
        throw new HttpError(400, 'INVALID_CARRIER_EVENT', 'Carrier tracking event is invalid.')
      }
      const occurredAt = new Date(input.occurredAt)
      if (
        !Number.isFinite(occurredAt.getTime()) ||
        occurredAt.getTime() > Date.now() + 5 * 60 * 1000
      ) {
        throw new HttpError(400, 'INVALID_CARRIER_EVENT', 'occurredAt must be a valid timestamp.')
      }
      const shipment = await repository.findByTrackingNumber(input.trackingNumber)
      if (!shipment || shipment.carrierCode !== carrierCode) {
        throw notFound('Shipment')
      }

      const nextStatus = eventStatuses[input.eventType]
      const allowedStatuses = Object.entries(transitions)
        .filter(([, nextStatuses]) => nextStatuses.includes(nextStatus))
        .map(([status]) => status)
      const event = {
        eventId: input.eventId,
        eventType: input.eventType,
        status: nextStatus,
        occurredAt,
        ...(typeof input.message === 'string'
          ? { message: input.message.slice(0, 240) }
          : {}),
      }
      const result = await repository.applyEvent(shipment._id ?? shipment.id, allowedStatuses, event)
      if (!result) {
        const current = await repository.findByTrackingNumber(input.trackingNumber)
        if (current?.events.some((item) => item.eventId === input.eventId)) {
          const updated = toResponse(current)
          const orderStatus = orderStatusForShipment(current.status)
          if (orderStatus) {
            await orderService.updateOrderStatus(
              String(current.orderId),
              { status: orderStatus },
              undefined,
              current.sellerId,
            )
          }
          return { shipment: updated, duplicate: true }
        }
        throw new HttpError(
          409,
          'INVALID_SHIPMENT_TRANSITION',
          `Shipment cannot transition from ${shipment.status} to ${nextStatus}.`,
        )
      }

      const orderStatus = orderStatusForShipment(result.shipment.status)
      if (orderStatus) {
        await orderService.updateOrderStatus(
          String(result.shipment.orderId),
          { status: orderStatus },
          undefined,
          result.shipment.sellerId,
        )
      }
      return { shipment: toResponse(result.shipment), duplicate: result.duplicate }
    },
  }
}
