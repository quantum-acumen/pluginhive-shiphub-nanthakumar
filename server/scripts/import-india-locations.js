import { databaseAddress } from '../db/databaseAddress.js'
import { createPostgresPool } from '../db/postgres.js'
import { importIndiaLocations } from '../db/indiaLocationImport.js'

const pool = createPostgresPool(databaseAddress(process.env, 'DATABASE_URL'))
try {
  const imported = await importIndiaLocations(pool, process.argv[2])
  console.log(imported ? 'India location catalogue imported.' : 'India location catalogue is already up to date.')
} finally {
  await pool.end()
}
