import { setTimeout as pause } from 'node:timers/promises'
import { logger } from '../logger.js'
import { shipmentRepository } from '../repositories/shipmentRepository.js'

export function startShipmentDocumentOutbox(publish, { repository = shipmentRepository, pollMs = 1000 } = {}) {
  const stop = new AbortController()

  async function dispatch(type) {
    const entry = await repository.claimDocument(type)
    if (!entry) return false
    let sent = false
    try {
      await publish(entry.message, AbortSignal.timeout(10_000))
      sent = true
    } catch (error) {
      logger.warn('Shipment document publish will retry', { eventId: entry.message.eventId, code: error.name })
    }
    await repository.finishDocument(type, entry, sent)
    return true
  }

  const loop = (async () => {
    while (!stop.signal.aborted) {
      const results = await Promise.allSettled(['label', 'manifest'].map(dispatch))
      for (const result of results) {
        if (result.status === 'rejected') {
          logger.warn('Shipment document outbox will retry', { code: result.reason.name })
        }
      }
      if (!results.some((result) => result.status === 'fulfilled' && result.value)) {
        await pause(pollMs, undefined, { signal: stop.signal }).catch(() => {})
      }
    }
  })()

  return async () => { stop.abort(); await loop }
}
