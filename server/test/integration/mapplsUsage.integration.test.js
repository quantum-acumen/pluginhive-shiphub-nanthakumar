import { randomUUID } from 'node:crypto'
import { createPostgresPool, initializePostgres } from '../../db/postgres.js'
import { createMapplsUsageRepository } from '../../repositories/mapplsUsageRepository.js'

const run = process.env.TEST_DATABASE_URL ? test : test.skip

run('reserves Mappls quota atomically across connections and enforces monthly and minute limits', async () => {
  const schema = `mappls_usage_${randomUUID().replaceAll('-', '')}`
  const root = createPostgresPool(process.env.TEST_DATABASE_URL)
  const address = new URL(process.env.TEST_DATABASE_URL)
  address.searchParams.set('options', `${address.searchParams.get('options') ?? ''} -c search_path=${schema}`.trim())
  const pool = createPostgresPool(address.href)
  try {
    await root.query(`CREATE SCHEMA ${schema}`)
    await initializePostgres(pool)
    const usage = createMapplsUsageRepository(pool)
    const result = await Promise.all(Array.from({ length: 8 }, () => usage.reserve(3)))
    expect(result.filter(Boolean).sort()).toEqual([1, 2, 3])
    await pool.query('UPDATE mappls_request_usage SET minute_requests = 25')
    await expect(usage.reserve(45_000)).resolves.toBeUndefined()
    await pool.query("UPDATE mappls_request_usage SET minute = minute - interval '1 minute'")
    await expect(usage.reserve(45_000)).resolves.toBe(4)
  } finally {
    await pool.end()
    try { await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`) } finally { await root.end() }
  }
})
