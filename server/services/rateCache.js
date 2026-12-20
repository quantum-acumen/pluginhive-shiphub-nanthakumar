import { createClient } from 'redis'
import { createHash } from 'node:crypto'
import { logger } from '../logger.js'

export const RATE_CACHE_TTL_SECONDS = 60

export function rateCacheKey(shipment, sellerId, carrierCodes = []) {
  const normalized = {
    sellerId,
    carrierCodes: [...carrierCodes].sort(),
    origin: shipment.origin.trim().toLowerCase(),
    destination: shipment.destination.trim().toLowerCase(),
    shipmentType: shipment.shipmentType,
    senderCountryCode: shipment.senderCountryCode,
    receiverCountryCode: shipment.receiverCountryCode,
    productCategory: shipment.productCategory,
    weightKg: shipment.weightKg,
    packageCount: shipment.packageCount,
    dimensions: {
      lengthCm: shipment.dimensions.lengthCm,
      widthCm: shipment.dimensions.widthCm,
      heightCm: shipment.dimensions.heightCm,
    },
  }
  return `shiphub:rates:v2:${createHash('sha256').update(JSON.stringify(normalized)).digest('hex')}`
}

export async function createRateCache({ url } = {}) {
  if (!url) return { available: false, get: async () => null, set: async () => {}, invalidate: async () => {}, close: async () => {} }
  const client = createClient({ url, socket: { reconnectStrategy: (retries) => retries > 3 ? false : Math.min(retries * 250, 1000) } })
  client.on('error', (error) => logger.warn('Redis rate cache connection error', { code: error.code ?? error.name }))
  try { await client.connect() } catch (error) {
    logger.warn('Redis rate cache is unavailable; rate requests will use carriers', { code: error.code ?? error.name })
  }
  const reconnectTimer = setInterval(() => {
    if (!client.isOpen) client.connect().catch(() => {})
  }, 5000)
  reconnectTimer.unref()
  return {
    get available() { return client.isReady },
    async get(key) {
      if (!client.isReady) return null
      const value = await client.get(key)
      return value ? JSON.parse(value) : null
    },
    async set(key, value) {
      if (client.isReady) await client.set(key, JSON.stringify(value), { EX: RATE_CACHE_TTL_SECONDS })
    },
    async invalidate() {
      if (!client.isReady) return
      for await (const key of client.scanIterator({ MATCH: 'shiphub:rates:v2:*', COUNT: 100 })) await client.del(key)
    },
    async close() {
      clearInterval(reconnectTimer)
      if (client.isOpen) await client.quit()
    },
  }
}
