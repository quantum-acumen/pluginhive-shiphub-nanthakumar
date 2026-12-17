import { databaseAddress } from '../db/databaseAddress.js'
import { connectMongo, disconnectMongo } from '../db/mongo.js'
import { createPostgresPool, initializePostgres } from '../db/postgres.js'
import { createTrackingDatabase } from '../../tracking-service/db.js'

async function migrate(env) {
  const sha = env.RELEASE_SHA
  if (!/^[a-f0-9]{40}$/.test(sha ?? '')) throw new Error('RELEASE_SHA must be a full Git commit SHA.')
  const orderUrl = databaseAddress(env, 'DATABASE_URL')
  const trackingUrl = databaseAddress(env, 'TRACKING_DATABASE_URL')
  const mongoUrl = databaseAddress(env, 'MONGODB_URI')
  const order = createPostgresPool(orderUrl, 5000, 1)
  const tracking = createTrackingDatabase({ connectionString: trackingUrl, poolMax: 1 })
  let lock
  try {
    lock = await order.connect()
    await lock.query('SELECT pg_advisory_lock(404041)')
    await lock.query(`CREATE TABLE IF NOT EXISTS shiphub_deploy_migrations (
      release_sha text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`)
    const completed = await lock.query('SELECT 1 FROM shiphub_deploy_migrations WHERE release_sha = $1', [sha])
    if (completed.rowCount) {
      console.log(`Migration already applied for ${sha}.`)
      return
    }
    await initializePostgres(lock)
    await tracking.initialize()
    await connectMongo(mongoUrl)
    await lock.query('INSERT INTO shiphub_deploy_migrations (release_sha) VALUES ($1)', [sha])
    console.log(`Migration applied for ${sha}.`)
  } finally {
    try {
      if (lock) {
        try { await lock.query('SELECT pg_advisory_unlock(404041)') } finally { lock.release() }
      }
    } finally {
      await Promise.all([order.end(), tracking.pool.end(), disconnectMongo()])
    }
  }
}

migrate(process.env).catch((error) => {
  const safeMessage = /^(RELEASE_SHA|DATABASE_URL|TRACKING_DATABASE_URL|MONGODB_URI) (must|required|is)/.test(error.message)
  console.error(safeMessage ? error.message : `Migration failed (${error.code ?? error.name}).`)
  process.exitCode = 1
})
