import { createHash } from 'node:crypto'
import { createClient } from 'redis'
import { logger } from '../logger.js'

export const RATE_CACHE_TTL_SECONDS = 60
const prefix = 'shiphub:quotes:v1'
const segment = (id) => encodeURIComponent(id).replaceAll('*', '%2A')
const cacheKey = (...parts) => [prefix, ...parts.map((part) => part === undefined ? '*' : segment(part))].join(':')

export function createRateCache({ url, client } = {}) {
  if (url && !client) {
    try {
      client = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 1000 } })
    } catch (error) {
      logger.warn('Redis quote cache configuration is invalid; using PostgreSQL rates', { code: error.code ?? error.name })
      return undefined
    }
    client.on('error', (error) => logger.warn('Redis quote cache connection error', { code: error.code ?? error.name }))
    void client.connect().catch((error) => logger.warn('Redis quote cache could not connect', { code: error.code ?? error.name }))
  }
  if (!client) return undefined

  const commands = () => client.withCommandOptions({ abortSignal: AbortSignal.timeout(500), rejectInFlight: true })

  return {
    forCarrier({ order, carrier, shipment, day, configurations }) {
      const context = createHash('sha256').update(JSON.stringify([day, shipment, carrier.code, carrier.name])).digest('hex')
      const entries = new Map(configurations.map(({ id, serviceId, serviceName, revision }) => [id, {
        key: cacheKey(order.sellerId, order.id, carrier.id ?? carrier.code, serviceId ?? serviceName, id, revision),
        fingerprint: context + ':' + serviceName,
        revision,
      }]))
      const hits = new Map()

      return {
        async load() {
          if (!client.isReady || !entries.size) return hits
          try {
            const records = await commands().mGet([...entries.values()].map(({ key }) => key))
            for (const [index, [id, entry]] of [...entries].entries()) {
              if (!records[index]) continue
              const { fingerprint, quote } = JSON.parse(records[index])
              if (fingerprint === entry.fingerprint && quote?.pricingBreakdown?.configurationId === id &&
                  quote.pricingBreakdown.revision === entry.revision && Number.isFinite(quote.price)) {
                hits.set(id, quote)
              }
            }
          } catch (error) {
            logger.warn('Quote cache read failed; using PostgreSQL rates', { code: error.code ?? error.name })
          }
          return hits
        },
        async store(quotes) {
          if (!client.isReady) return
          try {
            const redis = commands()
            await Promise.all(quotes.flatMap((quote) => {
              const { configurationId, revision } = quote.pricingBreakdown
              const entry = entries.get(configurationId)
              if (!entry || revision !== entry.revision || hits.has(configurationId)) return []
              return [redis.set(entry.key, JSON.stringify({ fingerprint: entry.fingerprint, quote }), { EX: RATE_CACHE_TTL_SECONDS })]
            }))
          } catch (error) {
            logger.warn('Quote cache write failed', { code: error.code ?? error.name })
          }
        },
      }
    },
    async invalidate({ sellerId, orderId, carrierId, serviceId }) {
      if (![sellerId, orderId, carrierId, serviceId].some(Boolean)) return
      try {
        if (!client.isReady) throw Object.assign(new Error('Redis is unavailable.'), { code: 'REDIS_UNAVAILABLE' })
        const redis = commands()
        const match = cacheKey(sellerId, orderId, carrierId, serviceId, undefined, undefined)
        for await (const keys of redis.scanIterator({ MATCH: match, COUNT: 100 })) {
          if (keys.length) await redis.unlink(keys)
        }
      } catch (error) {
        logger.warn('Quote cache invalidation failed; entries will expire', {
          outcome: 'quote_cache_invalidation_failed', code: error.code ?? error.name, sellerId, orderId, carrierId, serviceId,
        })
      }
    },
    close() {
      if (client.isOpen) client.destroy()
    },
  }
}
