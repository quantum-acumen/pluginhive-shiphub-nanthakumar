const eventTypes = new Set([
  'carrier.tracking-received',
  'shipment.label-created',
  'shipment.manifest-created',
])

export function validateTrackingMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) ||
      !eventTypes.has(message.type) || message.version !== 1 ||
      typeof message.eventId !== 'string' || !message.eventId.trim() || message.eventId.length > 200 ||
      typeof message.correlationId !== 'string' || !message.correlationId.trim() || message.correlationId.length > 128 ||
      typeof message.occurredAt !== 'string' || !Number.isFinite(Date.parse(message.occurredAt)) ||
      !message.payload || typeof message.payload !== 'object' || Array.isArray(message.payload)) {
    throw Object.assign(new Error('Tracking message does not match a supported contract.'), { permanent: true })
  }
  return message
}
