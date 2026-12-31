import { createHash } from 'node:crypto'

export function carrierEventKey(carrierCode, { trackingNumber, eventId }) {
  const scope = JSON.stringify([carrierCode.toLowerCase(), trackingNumber, eventId])
  return `carrier:v2:${createHash('sha256').update(scope).digest('hex')}`
}

const eventTypes = new Set([
  'carrier.tracking-received',
  'shipment.label-created',
  'shipment.manifest-created',
])

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const isNonEmptyString = (value, maxLength = 256) =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength

export const isTrackingTimestamp = (value) =>
  typeof value === 'string' && value.length <= 64 &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) &&
  Number.isFinite(Date.parse(value))

function hasValidPayload(type, payload) {
  if (type === 'carrier.tracking-received') {
    const { carrierCode, event } = payload
    return isNonEmptyString(carrierCode, 64) && isRecord(event) &&
      isNonEmptyString(event.eventId, 200) &&
      isNonEmptyString(event.trackingNumber, 128) &&
      isNonEmptyString(event.eventType, 64) &&
      isTrackingTimestamp(event.occurredAt) &&
      (!Object.hasOwn(event, 'message') || isNonEmptyString(event.message, 240))
  }

  const { orderId, sellerId, shipmentId } = payload
  if (!isNonEmptyString(orderId, 200) || !isNonEmptyString(sellerId, 200) || !isNonEmptyString(shipmentId, 200)) {
    return false
  }

  if (type === 'shipment.label-created') {
    return isNonEmptyString(payload.labelReference, 256) && isRecord(payload.label)
  }

  return isNonEmptyString(payload.manifestReference, 256) &&
    isTrackingTimestamp(payload.manifestCreatedAt) && isRecord(payload.manifest)
}

export function validateTrackingMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) ||
      !eventTypes.has(message.type) || message.version !== 1 ||
      typeof message.eventId !== 'string' || !message.eventId.trim() || message.eventId.length > 200 ||
      typeof message.correlationId !== 'string' || !message.correlationId.trim() || message.correlationId.length > 128 ||
      !isTrackingTimestamp(message.occurredAt) ||
      !isRecord(message.payload) || !hasValidPayload(message.type, message.payload)) {
    throw Object.assign(new Error('Tracking message does not match a supported contract.'), { permanent: true })
  }
  return message
}
