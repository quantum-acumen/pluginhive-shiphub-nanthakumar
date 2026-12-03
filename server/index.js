import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from './app.js'
import { connectMongo, disconnectMongo } from './db/mongo.js'
import { createPostgresPool, initializePostgres } from './db/postgres.js'
import { createReferenceRepository } from './repositories/referenceRepository.js'
import { createReferenceService } from './services/referenceService.js'
import * as orderService from './services/orderService.js'

const port = Number(process.env.PORT ?? 4000)
const host = process.env.HOST ?? '0.0.0.0'

const pause = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds))

async function connectWithRetry(connect, label) {
  let lastError
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    try {
      await connect()
      console.info(`${label} database connected.`)
      return
    } catch (error) {
      lastError = error
      console.error(
        `${label} database connection attempt ${attempt}/12 failed: ${error.message}`,
      )
      if (attempt < 12) await pause(1500)
    }
  }
  throw lastError
}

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

  const app = createApp({
    orderService,
    referenceService: createReferenceService(createReferenceRepository(pool)),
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
