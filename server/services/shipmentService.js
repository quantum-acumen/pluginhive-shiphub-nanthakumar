import mongoose from 'mongoose'
import { randomUUID } from 'node:crypto'
import { HttpError, notFound } from '../errors.js'
import { shipmentRepository } from '../repositories/shipmentRepository.js'

const transitions = {
  LabelCreated: ['Manifested', 'PickedUp', 'InTransit', 'Cancelled'],
  Manifested: ['PickedUp', 'Cancelled'],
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
const manualEventTypes = {
  PickedUp: 'PICKED_UP',
  InTransit: 'IN_TRANSIT',
  OutForDelivery: 'OUT_FOR_DELIVERY',
  Delivered: 'DELIVERED',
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
    manifestReference: shipment.manifestReference ?? null,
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
        clientOrderId: order.id,
        rateId: order.selectedRate.rateId,
        origin: order.origin,
        destination: order.destination,
        packageCount: order.packageCount,
        weightKg: order.weightKg,
        dimensions: order.selectedRate.dimensions,
      })
      try {
        const shipmentData = {
          id: randomUUID(),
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
        }
        if (typeof repository.createIfMissingForOrder === 'function') {
          const result = await repository.createIfMissingForOrder(shipmentData)
          return {
            shipment: toResponse(result.shipment),
            replayed: result.replayed,
          }
        }
        const shipment = await repository.create(shipmentData)
        return { shipment: toResponse(shipment), replayed: false }
      } catch (error) {
        if (error?.code === 11000 || error?.code === '23505') {
          const created = await repository.findByOrder(order.id, owningSellerId)
          if (created) return { shipment: toResponse(created), replayed: true }

          const trackingConflict = await repository.findByTrackingNumber?.(
            label.trackingNumber,
          )
          if (
            trackingConflict &&
            String(trackingConflict.orderId) === String(order.id)
          ) {
            return {
              shipment: toResponse(trackingConflict),
              replayed: true,
            }
          }

          if (trackingConflict) {
            throw new HttpError(
              409,
              'CARRIER_TRACKING_CONFLICT',
              'The carrier returned a tracking number already assigned to another shipment. Contact support before retrying.',
            )
          }
        }
        throw error
      }
    },
    async createManifest(orderId, sellerId) {
      validateOrderId(orderId)
      const order = await orderService.getOrder(orderId, undefined, sellerId)
      const owningSellerId = sellerId ?? order.sellerId
      const shipment = await repository.findByOrder(order.id, owningSellerId)
      if (!shipment) throw notFound('Shipment label')
      if (shipment.manifestReference) {
        return { shipment: toResponse(shipment), replayed: true }
      }
      if (shipment.status !== 'LabelCreated') {
        throw new HttpError(
          409,
          'MANIFEST_NOT_AVAILABLE',
          'A manifest can only be created before carrier pickup.',
        )
      }

      const manifestReference = `MAN-${randomUUID().slice(0, 12).toUpperCase()}`
      const manifestCreatedAt = new Date()
      const manifested = await repository.markManifested(
        shipment._id ?? shipment.id,
        manifestReference,
        manifestCreatedAt,
        {
          eventId: `manifest-${randomUUID()}`,
          eventType: 'MANIFESTED',
          status: 'Manifested',
          occurredAt: manifestCreatedAt,
          message: 'Shipment manifest created.',
        },
      )
      if (manifested) {
        return { shipment: toResponse(manifested), replayed: false }
      }

      const latest = await repository.findByOrder(order.id, owningSellerId)
      if (latest?.manifestReference) {
        return { shipment: toResponse(latest), replayed: true }
      }
      throw new HttpError(
        409,
        'MANIFEST_NOT_AVAILABLE',
        'The shipment changed before its manifest could be created.',
      )
    },
    async markStatus(orderId, input, sellerId) {
      validateOrderId(orderId)
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new HttpError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.')
      }
      const eventType = manualEventTypes[input.status]
      if (!eventType) {
        throw new HttpError(
          400,
          'INVALID_SHIPMENT_STATUS',
          'Status must be PickedUp, InTransit, OutForDelivery, or Delivered.',
        )
      }

      const order = await orderService.getOrder(orderId, undefined, sellerId)
      const owningSellerId = sellerId ?? order.sellerId
      const shipment = await repository.findByOrder(order.id, owningSellerId)
      if (!shipment) throw notFound('Shipment')
      if (shipment.status === input.status) {
        return { shipment: toResponse(shipment), order, duplicate: true }
      }
      if (input.status === 'PickedUp' && !shipment.manifestReference) {
        throw new HttpError(
          409,
          'MANIFEST_REQUIRED',
          'Create the shipment manifest before marking it as picked up.',
        )
      }

      const allowedStatuses = Object.entries(transitions)
        .filter(
          ([currentStatus, nextStatuses]) =>
            currentStatus !== 'LabelCreated' &&
            nextStatuses.includes(input.status),
        )
        .map(([status]) => status)
      if (!allowedStatuses.includes(shipment.status)) {
        throw new HttpError(
          409,
          'INVALID_SHIPMENT_TRANSITION',
          `Shipment cannot transition from ${shipment.status} to ${input.status}.`,
        )
      }

      const occurredAt = new Date()
      const result = await repository.applyEvent(
        shipment._id ?? shipment.id,
        allowedStatuses,
        {
          eventId: `manual-${randomUUID()}`,
          eventType,
          status: input.status,
          occurredAt,
          message: `Shipment status marked manually at ${occurredAt.toISOString()}.`,
        },
      )
      if (!result) {
        throw new HttpError(
          409,
          'INVALID_SHIPMENT_TRANSITION',
          'The shipment changed before its status could be updated.',
        )
      }

      const nextOrderStatus = orderStatusForShipment(input.status)
      const updatedOrder = nextOrderStatus
        ? await orderService.updateOrderStatus(
            order.id,
            { status: nextOrderStatus },
            undefined,
            order.sellerId,
          )
        : order
      return {
        shipment: toResponse(result.shipment),
        order: updatedOrder,
        duplicate: result.duplicate,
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
