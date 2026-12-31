import { carrierEventKey, validateTrackingMessage } from './message.js'
import { observeWebhookDuration, recordVerifiedDelivery } from '../observability/metrics.js'
import { injectTrace } from '../observability/tracing.js'

export function createTrackingProcessor({ database, documentStore, orderServiceInternalUrl, internalSecret, fetchImpl = fetch, logger = console }) {
  async function process(rawMessage) {
    const valid = validateTrackingMessage(rawMessage)
    const carrier = valid.type === 'carrier.tracking-received'
    const message = carrier ? { ...valid, eventId: carrierEventKey(valid.payload.carrierCode, valid.payload.event) } : valid
    const context = { service: 'tracking-service', eventId: message.eventId, correlationId: message.correlationId, eventType: message.type }
    logger.info('Tracking event received', { ...context, outcome: 'received' })
    let started
    try {
      // Tracking Step 04 -> Consult the PostgreSQL event ledger and skip events that already completed.
      started = await database.beginEvent(message)
    } catch (error) {
      logger.error('Could not record tracking event', { ...context, outcome: 'retry', error })
      throw error
    }
    if (started.completed) {
      logger.info('Completed tracking event was received again', { ...context, outcome: 'duplicate' })
      return { duplicate: true }
    }
    if (started.deferred) return { deferred: true }
    let webhookProcessingSeconds
    try {
      if (carrier) {
        const { carrierCode, event } = message.payload
        const { eventId, trackingNumber, eventType, occurredAt, message: note } = event
        const traceContext = injectTrace({})
        // Tracking Step 05 -> Forward the carrier event and trace context to the authenticated private Order Service callback.
        const response = await fetchImpl(new URL('/internal/events/carrier', orderServiceInternalUrl), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-ShipHub-Internal-Event': internalSecret,
            'X-Correlation-ID': message.correlationId,
            ...traceContext,
          },
          body: JSON.stringify({ carrierCode, event: { eventId, trackingNumber, eventType, occurredAt, message: note } }),
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        })
        if (!response.ok) throw new Error(`Order Service rejected tracking event (${response.status}).`)
        webhookProcessingSeconds = Math.max(0, (Date.now() - Date.parse(message.queuedAt ?? event.occurredAt)) / 1000)
      } else {
        const payload = message.payload
        const documentType = message.type === 'shipment.label-created' ? 'label' : 'manifest'
        const reference = documentType === 'label' ? payload.labelReference : payload.manifestReference
        if (![payload.orderId, payload.sellerId, payload.shipmentId, reference].every((value) => typeof value === 'string' && value.length > 0)) {
          throw Object.assign(new Error('Shipment document event is missing required references.'), { permanent: true })
        }
        const objectKey = `orders/${payload.orderId}/shipments/${payload.shipmentId}/${documentType}.json`
        const content = documentType === 'label' ? payload.label : payload.manifest
        // Tracking Step 05B -> For label or manifest events, write JSON to the deterministic S3 key and index it in PostgreSQL.
        await documentStore.put(objectKey, content)
        await database.saveDocument({
          shipmentId: payload.shipmentId,
          documentType,
          orderId: payload.orderId,
          sellerId: payload.sellerId,
          objectKey,
          reference,
        })
      }
      // Tracking Step 07 -> Record completion after the callback or document write succeeds.
      await database.finishEvent(message.eventId, started.leaseToken)
      if (webhookProcessingSeconds !== undefined) observeWebhookDuration(webhookProcessingSeconds)
      if (message.type === 'carrier.tracking-received' && message.payload.event.eventType === 'DELIVERED') {
        recordVerifiedDelivery(message.correlationId, { eventId: message.eventId }, (fields) => logger.info('Delivery processed', fields))
      }
      logger.info('Tracking event processed', { ...context, outcome: 'processed' })
      return { duplicate: false }
    } catch (error) {
      await database.failEvent(message.eventId, started.leaseToken, error)
      logger.error('Tracking event processing failed', { ...context, outcome: 'retry', error })
      throw error
    }
  }
  return { process }
}
