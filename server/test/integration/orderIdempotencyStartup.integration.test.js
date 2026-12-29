import { randomUUID } from 'node:crypto'
import mongoose from 'mongoose'
import { connectMongo, disconnectMongo } from '../../db/mongo.js'
import { Order } from '../../models/Order.js'

const integration = process.env.TEST_MONGODB_URI ? describe : describe.skip

integration('order idempotency index upgrades', () => {
  test.each([true, false])('starts with the existing scoped index (seller-first: %s)', async (sellerFirst) => {
    const database = new URL(process.env.TEST_MONGODB_URI)
    database.pathname = `/shiphub_index_test_${randomUUID().replaceAll('-', '')}`
    const client = new mongoose.mongo.MongoClient(database.toString())
    const orders = client.db().collection('orders')
    const existingName = 'unique_seller_idempotency_key'
    const newName = 'unique_idempotency_key_by_seller'
    const keyFilter = { idempotencyKey: { $type: 'string' } }
    try {
      await orders.createIndex(
        sellerFirst ? { idempotencySellerId: 1, idempotencyKey: 1 } : { idempotencyKey: 1, idempotencySellerId: 1 },
        {
          name: existingName,
          unique: true,
          partialFilterExpression: sellerFirst ? { idempotencySellerId: { $type: 'string' }, ...keyFilter } : keyFilter,
        },
      )
      await orders.insertOne({ orderNumber: 'first', idempotencyKey: 'shared', idempotencySellerId: 'seller-1' })

      await connectMongo(database.toString())
      const names = (await Order.collection.indexes()).map(({ name }) => name)
      expect(names).toContain(existingName)
      if (sellerFirst) expect(names).toContain(newName)
      else expect(names).not.toContain(newName)

      await expect(orders.insertOne({ orderNumber: 'second', idempotencyKey: 'shared', idempotencySellerId: 'seller-2' }))
        .resolves.toMatchObject({ acknowledged: true })
      await expect(orders.insertOne({ orderNumber: 'retry', idempotencyKey: 'shared', idempotencySellerId: 'seller-1' }))
        .rejects.toMatchObject({ code: 11000 })
    } finally {
      try {
        await disconnectMongo()
        await client.db().dropDatabase()
      } finally {
        await client.close()
      }
    }
  })
})
