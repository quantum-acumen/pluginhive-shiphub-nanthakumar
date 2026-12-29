import { createClient } from 'redis'
import { logger } from '../logger.js'

export function connectAuthRedis(url) {
  if (!url) return undefined
  const client = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 1000 } })
  client.on('error', (error) => logger.warn('Redis authentication connection error', { code: error.code ?? error.name }))
  void client.connect().catch((error) => {
    if (client.isOpen) logger.warn('Redis authentication connection could not start', { code: error.code ?? error.name })
  })
  return client
}
