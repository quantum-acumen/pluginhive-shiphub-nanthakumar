import { randomUUID } from 'node:crypto'
import { HttpError, notFound } from '../errors.js'
import { shipmentRepository } from '../repositories/shipmentRepository.js'
import { eventStatuses, manualEventTypes, transitions } from '../constants/constant.js'
import { orderStatusForShipment, toManifestDocument, toResponse, validateOrderId } from '../utils/commons.js'
import { carrierRejection, requireAvailableServices } from './carrierCapabilities.js'
import { requireDomesticShipment } from './shipmentDetails.js'
import { logger } from '../logger.js'
import { injectTrace } from '../../observability/tracing.js'


export function createShipmentService({
  orderService,
  carrierClient,
  repository = shipmentRepository,
  publishTrackingEvent,
  listPermittedCarriers,
  validateSelectedRate,
}) {
  function requireOpenOrder(order) {
    if (order.status === 'Cancelled') {
      throw new HttpError(409, 'ORDER_CANCELLED', 'Cancelled orders cannot be fulfilled.')
    }
  }
  const durableDocuments = Boolean(publishTrackingEvent && repository.queueDocument)
  const publishDocumentEvent = async (shipment, type, message) => {
    if (!publishTrackingEvent) return
    if (durableDocuments) return repository.queueDocument(shipment.id, type, message)
    try {
      await publishTrackingEvent(message)
      logger.info('Tracking event published', { outcome: 'tracking_event_published', eventId: message.eventId, correlationId: message.correlationId ?? null })
    } catch (error) {
      logger.error('Tracking event publish failed', { outcome: 'tracking_event_publish_failed', eventId: message.eventId, correlationId: message.correlationId ?? null, error })
      // Document failure -> Label or manifest data is already saved. Retrying can publish its stable event ID again.
      throw new HttpError(503, 'TRACKING_QUEUE_UNAVAILABLE', 'Shipment was saved, but its tracking document event could not be queued. Retry the request.')
    }
  }
  const labelMessage = (shipment, label, correlationId) => ({
    type: 'shipment.label-created',
    version: 1,
    eventId: `label:${shipment.id}`,
    occurredAt: label?.createdAt ?? shipment.createdAt ?? new Date().toISOString(),
    correlationId: correlationId ?? randomUUID(),
    traceContext: injectTrace({}),
    payload: {
      orderId: String(shipment.orderId),
      sellerId: String(shipment.sellerId),
      shipmentId: String(shipment.id),
      labelReference: shipment.labelReference,
      label: label ?? {
        carrierCode: shipment.carrierCode,
        carrierName: shipment.carrierName,
        serviceName: shipment.serviceName,
        rateId: shipment.rateId,
        trackingNumber: shipment.trackingNumber,
        labelReference: shipment.labelReference,
      },
    },
  })
  const manifestMessage = (shipment, correlationId) => ({
    type: 'shipment.manifest-created',
    version: 1,
    eventId: `manifest:${shipment.id}:${shipment.manifestReference}`,
    occurredAt: shipment.manifestCreatedAt ?? new Date().toISOString(),
    correlationId: correlationId ?? randomUUID(),
    traceContext: injectTrace({}),
    payload: {
      orderId: String(shipment.orderId),
      sellerId: String(shipment.sellerId),
      shipmentId: String(shipment.id),
      manifestReference: shipment.manifestReference,
      manifestCreatedAt: shipment.manifestCreatedAt,
      manifest: toManifestDocument(shipment),
    },
  })
  const publishLabelEvent = (shipment, label, correlationId) =>
    publishDocumentEvent(shipment, 'label', labelMessage(shipment, label, correlationId))
  const publishManifestEvent = (shipment, correlationId) =>
    publishDocumentEvent(shipment, 'manifest', manifestMessage(shipment, correlationId))
  return {
    async getTrackingByNumber(trackingNumber, { role, sellerId }) {
      if (role !== 'admin' && (role !== 'seller' || !sellerId)) {
        throw new HttpError(403, 'FORBIDDEN', 'Shipment tracking requires an admin or seller account.')
      }
      if (typeof trackingNumber !== 'string' || !trackingNumber.trim() || trackingNumber.length > 80) {
        throw new HttpError(400, 'INVALID_TRACKING_NUMBER', 'Enter a tracking number of up to 80 characters.')
      }
      const shipment = await repository.findByTrackingNumber(trackingNumber, role === 'seller' ? sellerId : undefined)
      if (!shipment) throw notFound('Shipment')
      return toResponse(shipment)
    },
    async getShipment(orderId, sellerId, { includeDocumentId = false } = {}) {
      validateOrderId(orderId)
      const order = await orderService.getOrder(orderId, undefined, sellerId)
      const owningSellerId = sellerId ?? order.sellerId
      const shipment = await repository.findByOrder(order.id, owningSellerId)
      const response = toResponse(shipment)
      if (response && includeDocumentId) response.documentShipmentId = String(shipment.id)
      return response
    },
    async createLabel(orderId, sellerId, correlationId) {
      validateOrderId(orderId)
      // Label Generation Step 03 -> Load the seller-scoped order. A saved shipment can replay its document event.
      const { order, generatedLabel } = await orderService.getOrderForLabel(orderId, sellerId)
      requireOpenOrder(order)
      const owningSellerId = sellerId ?? order.sellerId
      const existing = await repository.findByOrder(order.id, owningSellerId)
      if (existing) {
        await publishLabelEvent(existing, generatedLabel?.document ?? null, correlationId)
        return { shipment: toResponse(existing), replayed: true }
      }

      requireDomesticShipment(order)
      let savedLabel = generatedLabel
      if (!savedLabel) {
        if (order.status !== 'Pending' || !order.selectedRate) {
          throw new HttpError(
            409,
            'RATE_SELECTION_REQUIRED',
            'Select a carrier rate before generating a shipping label.',
          )
        }
        // Label Generation Step 04 -> Reserve the Pending order before checking the selected carrier's current permissions.
        const labelToken = await orderService.reserveLabel(order)
        let labelReturned = false
        try {
          const { carrierCode } = order.selectedRate
          const carriers = await listPermittedCarriers(owningSellerId)
          const carrier = carriers.find(({ code, isActive }) => code === carrierCode && isActive !== false)
          if (!carrier) {
            throw new HttpError(409, 'CARRIER_NOT_PERMITTED', 'The selected carrier is no longer available to this seller. Choose another carrier rate.')
          }
          if (carrier.hasRateIntegration === false) {
            throw new HttpError(409, 'CARRIER_INTEGRATION_UNAVAILABLE', 'The selected carrier has no shipping integration configured. Choose another carrier rate.')
          }
          const reason = carrierRejection(carrier, { ...order, dimensions: order.selectedRate.dimensions }, order.selectedRate.serviceName)
          if (reason) requireAvailableServices([{ reason }])
          await validateSelectedRate?.(order)
          // Label Generation Step 05 -> Request the carrier label using the selected rate and stored shipping details.
          const label = await carrierClient.createLabel({
            orderNumber: order.orderNumber,
            clientOrderId: order.id,
            rateId: order.selectedRate.rateId,
            origin: order.origin,
            destination: order.destination,
            packageCount: order.packageCount,
            weightKg: order.weightKg,
            dimensions: order.selectedRate.dimensions,
            ...(order.shipmentType ? {
              shipmentType: order.shipmentType, senderAddress: order.senderAddress, receiverAddress: order.receiverAddress,
              senderCountryCode: order.senderCountryCode, receiverCountryCode: order.receiverCountryCode,
              productQuantity: order.productQuantity,
            } : {}),
            configuredService: { carrierCode, carrierName: order.selectedRate.carrierName, serviceName: order.selectedRate.serviceName },
          })
          labelReturned = true
          if (label.carrierCode !== carrierCode || label.serviceName !== order.selectedRate.serviceName ||
              label.rateId !== order.selectedRate.rateId) {
            throw new HttpError(502, 'INVALID_CARRIER_RESPONSE', 'The carrier returned a label for a different carrier.')
          }
          // Save the carrier result and edit lock together against the order used for the label.
          // Label Generation Step 06 -> Persist the returned label against the reservation to lock edits and support retries.
          savedLabel = await orderService.saveGeneratedLabel(order, {
            document: label,
            shipment: {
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
            },
          }, undefined, labelToken)
        } finally {
          if (!labelReturned) await orderService.releaseLabel(order.id, labelToken)
        }
      }
      const { shipment: shipmentData, document: label } = savedLabel
      const labelOutbox = durableDocuments ? [labelMessage(shipmentData, label, correlationId)] : []
      try {
        if (typeof repository.createIfMissingForOrder === 'function') {
          // Label Generation Step 07 -> Upsert the shipment and its pending label event together.
          const result = await repository.createIfMissingForOrder(shipmentData, ...labelOutbox)
          if (!durableDocuments || result.replayed) await publishLabelEvent(result.shipment, label, correlationId)
          return {
            shipment: toResponse(result.shipment),
            replayed: result.replayed,
          }
        }
        const shipment = await repository.create(shipmentData, ...labelOutbox)
        if (!durableDocuments) await publishLabelEvent(shipment, label, correlationId)
        return { shipment: toResponse(shipment), replayed: false }
      } catch (error) {
        if (error?.code === 11000 || error?.code === '23505') {
          const created = await repository.findByOrder(order.id, owningSellerId)
          if (created) {
            if (durableDocuments) await publishLabelEvent(created, label, correlationId)
            return { shipment: toResponse(created), replayed: true }
          }

          const trackingConflict = await repository.findByTrackingNumber?.(label.trackingNumber)
          if (trackingConflict && String(trackingConflict.orderId) === String(order.id)) {
            if (durableDocuments) await publishLabelEvent(trackingConflict, label, correlationId)
            return { shipment: toResponse(trackingConflict), replayed: true }
          }
          if (trackingConflict) {
            await orderService.discardGeneratedLabel(order.id, shipmentData.id)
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
    // Manifest Step 02B -> Validate ownership and the saved shipment, then reuse an existing manifest on retry.
    async createManifest(orderId, sellerId, correlationId) {
      validateOrderId(orderId)
      const order = await orderService.getOrder(orderId, undefined, sellerId)
      requireOpenOrder(order)
      const owningSellerId = sellerId ?? order.sellerId
      const shipment = await repository.findByOrder(order.id, owningSellerId)
      if (!shipment) throw notFound('Shipment label')
      if (shipment.manifestReference) {
        await publishManifestEvent(shipment, correlationId)
        return { shipment: toResponse(shipment), replayed: true }
      }
      requireDomesticShipment(order)
      if (shipment.status !== 'LabelCreated') {
        throw new HttpError(
          409,
          'MANIFEST_NOT_AVAILABLE',
          'A manifest can only be created before carrier pickup.',
        )
      }

      // Manifest Step 03 -> Generate a reference for an eligible labelled shipment after handling existing-manifest replays.
      const manifestReference = `MAN-${randomUUID().slice(0, 12).toUpperCase()}`
      const manifestCreatedAt = new Date()
      const manifestOutbox = durableDocuments
        ? [manifestMessage({ ...shipment, manifestReference, manifestCreatedAt }, correlationId)] : []
      // Manifest Step 04 -> Atomically mark the shipment Manifested and record the manifest event in MongoDB.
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
        ...manifestOutbox,
      )
      if (manifested) {
        // Manifest Step 05 -> The shipment update already staged the event when the repository supports an outbox.
        if (!durableDocuments) await publishManifestEvent(manifested, correlationId)
        return { shipment: toResponse(manifested), replayed: false }
      }

      const latest = await repository.findByOrder(order.id, owningSellerId)
      if (latest?.manifestReference) {
        await publishManifestEvent(latest, correlationId)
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
      requireOpenOrder(order)
      const owningSellerId = sellerId ?? order.sellerId
      const shipment = await repository.findByOrder(order.id, owningSellerId)
      if (!shipment) throw notFound('Shipment')
      if (shipment.status === input.status) {
        return { shipment: toResponse(shipment), order, duplicate: true }
      }
      // Pickup Step 03 -> Require a manifest before recording manual pickup and enforce the transition table.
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
      // Pickup Step 04 -> Conditionally append the manual milestone, synchronize the order status and return both records.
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

      // Delivery Step 02 -> Derive the order update from the accepted manual shipment milestone.
      const nextOrderStatus = orderStatusForShipment(result.shipment.status)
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
    // Tracking Step 06 -> Match the carrier and tracking number, deduplicate events and synchronize the order status.
    async processCarrierEvent(input, carrierCode) {
      const eventType = typeof input?.eventType === 'string' ? input.eventType.trim().toUpperCase() : ''
      if (typeof carrierCode === 'string') carrierCode = carrierCode.toLowerCase()
      if (
        !input ||
        typeof input !== 'object' ||
        typeof input.eventId !== 'string' ||
        !input.eventId.trim() || input.eventId.length > 128 ||
        typeof input.trackingNumber !== 'string' ||
        !input.trackingNumber.trim() || input.trackingNumber.length > 80 ||
        typeof input.occurredAt !== 'string' || !Object.hasOwn(eventStatuses, eventType)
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
      const nextStatus = eventStatuses[eventType]
      const allowedStatuses = Object.entries(transitions)
        .filter(([, nextStatuses]) => nextStatuses.includes(nextStatus))
        .map(([status]) => status)
      const event = {
        eventId: input.eventId,
        eventType,
        status: nextStatus,
        occurredAt,
        ...(typeof input.message === 'string'
          ? { message: input.message.slice(0, 240) }
          : {}),
      }
      if (typeof carrierCode !== 'string') throw notFound('Shipment')
      const result = await repository.applyCarrierEvent(input.trackingNumber, carrierCode, allowedStatuses, event)
      if (!result) throw notFound('Shipment')
      if (result.rejected) {
        throw new HttpError(
          409,
          'INVALID_SHIPMENT_TRANSITION',
          `Shipment cannot transition from ${result.shipment.status} to ${nextStatus}.`,
        )
      }

      if (result.historical) return { shipment: toResponse(result.shipment), historical: true, duplicate: result.duplicate }
      const orderStatus = orderStatusForShipment(result.shipment.status)
      if (orderStatus) {
        const orderId = String(result.shipment.orderId)
        try {
          await orderService.updateOrderStatus(orderId, { status: orderStatus }, undefined, result.shipment.sellerId)
        } catch (error) {
          if (error.code !== 'INVALID_ORDER_TRANSITION') throw error
          const current = await orderService.getOrder(orderId, undefined, result.shipment.sellerId)
          if (orderStatus !== 'In Transit' || !['Delivered', 'Cancelled'].includes(current.status)) throw error
        }
      }
      return { shipment: toResponse(result.shipment), duplicate: result.duplicate }
    },
  }
}
