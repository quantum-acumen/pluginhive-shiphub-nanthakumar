import { databaseAddress } from '../db/databaseAddress.js'
import { connectMongo, disconnectMongo, loadLegacyCarrierRateCards } from '../db/mongo.js'
import { createPostgresPool, initializePostgres } from '../db/postgres.js'
import { migrateCarrierRateCatalog } from '../db/migrations/carrierRateCatalog.js'
import { migrateOrderIdempotency } from '../db/orderIdempotency.js'
import { createTrackingDatabase } from '../../tracking-service/db.js'
import { importIndiaLocations } from '../db/indiaLocationImport.js'

async function migrate(env) {
  const sha = env.RELEASE_SHA
  if (!/^[a-f0-9]{40}$/.test(sha ?? '')) throw new Error('RELEASE_SHA must be a full Git commit SHA.')
  const orderUrl = databaseAddress(env, 'DATABASE_URL')
  const trackingUrl = databaseAddress(env, 'TRACKING_DATABASE_URL')
  const mongoUrl = databaseAddress(env, 'MONGODB_URI')
  if (env.POSTGRES_BOOTSTRAP_URL) {
    await bootstrapPostgres(env, [orderUrl, trackingUrl])
  }
  const order = createPostgresPool(orderUrl, 5000, 2)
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
    await importIndiaLocations(order, undefined, { preserveCustom: true })
    await tracking.initialize()
    await connectMongo(mongoUrl)
    await migrateOrderIdempotency()
    await migrateCarrierRateCatalog(order, loadLegacyCarrierRateCards)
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

async function bootstrapPostgres(env, applicationUrls) {
  const adminUrl = databaseAddress({ ...env, DATABASE_URL: env.POSTGRES_BOOTSTRAP_URL }, 'DATABASE_URL')
  const endpoint = new URL(adminUrl)
  const databases = applicationUrls.map((value) => new URL(value))
  if (databases.some(({ host, username, pathname, password }) =>
    host !== endpoint.host || !/^\/shiphub_(orders|tracking)$/.test(pathname) || username !== pathname.slice(1) || !password) ||
    new Set(databases.map(({ pathname }) => pathname)).size !== databases.length) {
    throw new Error('DATABASE_URL and TRACKING_DATABASE_URL must specify distinct ShipHub lab logins on the bootstrap PostgreSQL instance.')
  }

  const pool = createPostgresPool(adminUrl, 5000, 1)
  try {
    const client = await pool.connect()
    try {
      await client.query('SELECT pg_advisory_lock(404040)')
      await client.query(`CREATE FUNCTION pg_temp.shiphub_create_login(role_name text, role_password text)
        RETURNS void LANGUAGE plpgsql AS $$
        BEGIN
          EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', role_name, role_password);
        EXCEPTION WHEN OTHERS THEN
          RAISE EXCEPTION 'Could not create ShipHub database login.' USING ERRCODE = SQLSTATE;
        END;
        $$`)
      for (const { username, password } of databases) {
        const existingRole = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [username])
        if (!existingRole.rowCount) {
          await client.query('SELECT pg_temp.shiphub_create_login($1, $2)', [username, decodeURIComponent(password)])
        }
        // PostgreSQL 16+ grants the role creator ADMIN but may omit SET.
        const membership = await client.query("SELECT pg_has_role(current_user, $1::name, 'SET') AS can_set", [username])
        if (!membership.rows[0].can_set) {
          await client.query(`GRANT "${username}" TO CURRENT_USER WITH SET TRUE`)
        }
        const existingDb = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [username])
        if (!existingDb.rowCount) {
          const database = await client.query("SELECT format('CREATE DATABASE %1$I OWNER %1$I', $1::text) AS sql", [username])
          await client.query(database.rows[0].sql)
        }
        await client.query(`SET ROLE "${username}"`)
        try {
          await client.query(`REVOKE CONNECT ON DATABASE "${username}" FROM PUBLIC`)
        } finally {
          await client.query('RESET ROLE')
        }
      }
    } finally {
      client.release(true)
    }
  } finally {
    await pool.end()
  }
}

migrate(process.env).catch((error) => {
  const safeMessage = /^(RELEASE_SHA|DATABASE_URL|TRACKING_DATABASE_URL|MONGODB_URI) (must|required|is)/.test(error.message)
  console.error(safeMessage ? error.message : `Migration failed (${error.code ?? error.name}).`)
  process.exitCode = 1
})
