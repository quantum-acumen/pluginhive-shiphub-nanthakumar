import { jest } from '@jest/globals'
import { createOrderSearchIndex } from '../../services/orderSearchIndex.js'

test('free-text search ranks customer and product matches within the seller scope', async () => {
  const fetchImpl = jest.fn(async () => Response.json({ hits: { hits: [{ _id: 'order-1' }, { _id: 'order-2' }] } }))
  const search = createOrderSearchIndex({ url: 'https://search.example.test', fetchImpl })

  await expect(search.search('compas', 'seller-1')).resolves.toEqual(['order-1', 'order-2'])

  const [, { body }] = fetchImpl.mock.calls[0]
  expect(JSON.parse(body)).toMatchObject({
    sort: ['_score', { orderId: 'asc' }],
    query: { bool: {
      must: [{ multi_match: { query: 'compas', fields: ['customerName', 'productName'], fuzziness: 'AUTO' } }],
      filter: [{ term: { deleted: false } }, { term: { sellerId: 'seller-1' } }],
    } },
  })
})

test('free-text search rejects incomplete results from a timed-out index query', async () => {
  const fetchImpl = jest.fn(async () => Response.json({ timed_out: true, hits: { hits: [{ _id: 'partial' }] } }))
  const search = createOrderSearchIndex({ url: 'https://search.example.test', fetchImpl })

  await expect(search.search('compas')).rejects.toThrow('OpenSearch query timed out.')
})
