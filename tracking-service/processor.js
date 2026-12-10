import { validateTrackingMessage } from './message.js'

export function createTrackingProcessor({ database, documentStore, orderServiceInternalUrl, internalSecret, fetchImpl = fetch, logger = console }) {
  async function process(rawMessage) {
    const message = validateTrackingMessage(rawMessage)
    const context = { service: 'tracking-service', eventId: message.eventId, correlationId: message.correlationId, eventType: message.type }
    logger.info(JSON.stringify({ ...context, outcome: 'received' }))
    let started
    try {
      started = await database.beginEvent(message)
    } catch (error) {
      logger.error(JSON.stringify({ ...context, outcome: 'retry', error: error.message }))
      throw error
    }
    if (started.completed) {
      logger.info(JSON.stringify({ ...context, outcome: 'duplicate' }))
      return { duplicate: true }
    }
    try {
      if (message.type === 'carrier.tracking-received') {
        const { carrierCode, event } = message.payload
        const response = await fetchImpl(new URL('/internal/events/carrier', orderServiceInternalUrl), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-ShipHub-Internal-Event': internalSecret,
            'X-Correlation-ID': message.correlationId,
          },
          body: JSON.stringify({ carrierCode, event }),
          signal: AbortSignal.timeout(5000),
        })
        if (!response.ok) throw new Error(`Order Service rejected tracking event (${response.status}).`)
      } else {
        const payload = message.payload
        const documentType = message.type === 'shipment.label-created' ? 'label' : 'manifest'
        const reference = documentType === 'label' ? payload.labelReference : payload.manifestReference
        if (![payload.orderId, payload.sellerId, payload.shipmentId, reference].every((value) => typeof value === 'string' && value.length > 0)) {
          throw Object.assign(new Error('Shipment document event is missing required references.'), { permanent: true })
        }
        const objectKey = `orders/${payload.orderId}/shipments/${payload.shipmentId}/${documentType}.json`
        const content = documentType === 'label' ? payload.label : payload.manifest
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
      await database.finishEvent(message.eventId)
      logger.info(JSON.stringify({ ...context, outcome: 'processed' }))
      return { duplicate: false }
    } catch (error) {
      await database.failEvent(message.eventId, error)
      logger.error(JSON.stringify({ ...context, outcome: 'retry', error: error.message }))
      throw error
    }
  }
  return { process }
}
