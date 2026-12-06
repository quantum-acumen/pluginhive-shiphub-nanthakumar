import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from './app.js'
import { connectMongo, disconnectMongo } from './db/mongo.js'
import { createPostgresPool, initializePostgres } from './db/postgres.js'
import { connectWithRetry } from './db/retry.js'
import { createReferenceRepository } from './repositories/referenceRepository.js'
import { userRepository } from './repositories/userRepository.js'
import { createReferenceService } from './services/referenceService.js'
import { createUserService } from './services/userService.js'
import { createAuthService } from './services/authService.js'
import { createCarrierClient } from './services/carrierClient.js'
import { createRateService } from './services/rateService.js'
import { createShipmentService } from './services/shipmentService.js'
import * as orderService from './services/orderService.js'

const port = Number(process.env.PORT ?? 4000)
const host = process.env.HOST ?? '0.0.0.0'

export async function startServer() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is required.')
  const pool = createPostgresPool(process.env.DATABASE_URL)
  try {
    await Promise.all([
      connectWithRetry(
        () => connectMongo(process.env.MONGODB_URI),
        'MongoDB',
      ),
      connectWithRetry(async () => {
        await pool.query('SELECT 1')
        await initializePostgres(pool)
      }, 'PostgreSQL'),
    ])
  } catch (error) {
    await pool.end()
    await disconnectMongo()
    throw error
  }

  const referenceService = createReferenceService(
    createReferenceRepository(pool),
  )
  const userService = createUserService(userRepository)
  const carrierClient = createCarrierClient()
  const authService = createAuthService({
    userService,
    referenceService,
    users: userRepository,
  })
  const app = createApp({
    orderService,
    referenceService,
    userService,
    authService,
    rateService: createRateService({ orderService, carrierClient }),
    shipmentService: createShipmentService({ orderService, carrierClient }),
  })
  const server = createServer(app)
  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error)
      server.once('error', onError)
      server.listen(port, host, () => {
        server.off('error', onError)
        resolve()
      })
    })
  } catch (error) {
    await Promise.all([pool.end(), disconnectMongo()])
    throw error
  }
  console.info(`ShipHub API listening at http://${host}:${port}`)

  const shutdown = async () => {
    server.close(async (error) => {
      if (error) console.error('HTTP server shutdown failed:', error)
      await Promise.all([pool.end(), disconnectMongo()])
    })
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  return server
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch((error) => {
    console.error('ShipHub failed to start:', error)
    process.exitCode = 1
  })
}
