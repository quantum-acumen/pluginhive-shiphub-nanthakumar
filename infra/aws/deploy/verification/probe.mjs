import { databaseAddress } from './server/db/databaseAddress.js'
import { createPostgresPool } from './server/db/postgres.js'

try {
  const response = await fetch('http://tracking.shiphub-day41.internal:4008/health/ready', { signal: AbortSignal.timeout(8000) })
  const readiness = await response.json()
  if (!response.ok || readiness.dependencies?.postgres !== 'ok' || readiness.dependencies?.sqs !== 'ok') {
    throw new Error('Tracking Service readiness failed.')
  }
  console.log(JSON.stringify(readiness))

  const carrierResponse = await fetch('http://carrier.shiphub-day41.internal:4010/health/live', {
    signal: AbortSignal.timeout(8000),
  })
  const carrier = await carrierResponse.json()
  if (!carrierResponse.ok || carrier.status !== 'ok') throw new Error('Carrier Mock health check failed.')
  console.log(JSON.stringify({ service: 'carrier-mock', check: 'liveness', status: carrier.status }))
  for (const name of ['DATABASE_URL', 'TRACKING_DATABASE_URL']) {
    const pool = createPostgresPool(databaseAddress(process.env, name), 5000, 1)
    try {
      const { rows: [tls] } = await pool.query('SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()')
      if (!tls?.ssl) throw new Error('PostgreSQL session was not encrypted.')
      console.log(JSON.stringify({ connection: name, tls: tls.ssl, protocol: tls.version }))
    } finally {
      await pool.end()
    }
  }
} catch (error) {
  console.error(JSON.stringify({ outcome: 'private_probe_failed', code: error.code ?? error.name }))
  process.exitCode = 1
}
