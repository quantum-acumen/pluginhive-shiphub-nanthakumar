import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const { Client } = pg
const schemaPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../db/postgres-schema.sql')
const connectionString = process.env.DATABASE_URL
if (!connectionString) throw new Error('DATABASE_URL must point to an isolated validation database.')

const client = new Client({ connectionString })
const schema = await readFile(schemaPath, 'utf8')
try {
  await client.connect()

  // PostgreSQL DDL is transactional here, so CI can verify rollback behavior
  // without leaving test tables behind before the repeatability check.
  await client.query('BEGIN')
  await client.query(schema)
  const transactionTables = await client.query(`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_name IN ('carriers', 'sellers')
  `)
  if (transactionTables.rowCount !== 2) throw new Error('Schema did not create both reference tables.')
  await client.query('ROLLBACK')

  const afterRollback = await client.query(`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_name IN ('carriers', 'sellers')
  `)
  if (afterRollback.rowCount !== 0) throw new Error('Schema rollback left reference tables behind.')

  await client.query(schema)
  await client.query(schema)
  const carrierType = await client.query(`
    SELECT data_type FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'carriers' AND column_name = 'id'
  `)
  const sellerCarrierType = await client.query(`
    SELECT data_type FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'sellers' AND column_name = 'carrier_id'
  `)
  if (carrierType.rows[0]?.data_type !== 'uuid' || sellerCarrierType.rows[0]?.data_type !== 'uuid') {
    throw new Error('Seller carrier reference must use the carriers UUID type.')
  }
  console.log('PostgreSQL schema validation passed: transactional rollback, repeatable setup, and UUID reference types.')
} finally {
  await client.end()
}
