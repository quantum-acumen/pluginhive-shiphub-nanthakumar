import { databaseAddress } from '../db/databaseAddress.js'
import { connectMongo, disconnectMongo } from '../db/mongo.js'
import { migrateOrderIdempotency } from '../db/orderIdempotency.js'

try {
  await connectMongo(databaseAddress(process.env, 'MONGODB_URI'), undefined, false)
  await migrateOrderIdempotency({ finalize: true })
  console.log('Seller-scoped order idempotency is active.')
} catch (error) {
  console.error(`Order idempotency finalization failed (${error.code ?? error.name}).`)
  process.exitCode = 1
} finally {
  await disconnectMongo()
}
