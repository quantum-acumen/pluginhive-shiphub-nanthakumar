import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const { Pool } = pg
const serverDirectory = path.dirname(fileURLToPath(import.meta.url))

export function createPostgresPool(connectionString) {
  if (!connectionString) throw new Error('DATABASE_URL is required.')
  return new Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 5000,
  })
}

export async function initializePostgres(pool) {
  const schema = await readFile(
    path.join(serverDirectory, 'postgres-schema.sql'),
    'utf8',
  )
  await pool.query(schema)
}
