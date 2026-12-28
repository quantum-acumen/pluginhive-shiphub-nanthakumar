import { jest } from '@jest/globals'
import { createOrderSearchIndex } from '../../services/orderSearchIndex.js'

test('customer name search uses fuzzy customer-only matching and continues beyond the first page', async () => {
  const firstPage = Array.from({ length: 1000 }, (_, index) => ({ _id: String(index), sort: [String(index)] }))
  const lastHit = { _id: 'last-id', sort: ['last-id'] }
  const fetchImpl = jest.fn()
    .mockResolvedValueOnce(Response.json({ hits: { hits: firstPage } }))
    .mockResolvedValueOnce(Response.json({ hits: { hits: [lastHit] } }))
  const search = createOrderSearchIndex({ url: 'https://search.example.test', fetchImpl })

  const ids = await search.searchCustomerName('Rnia Chen', 'seller-1')

  expect(ids).toEqual([...firstPage.map(({ _id }) => _id), lastHit._id])
  const [first, next] = fetchImpl.mock.calls.map(([, { body }]) => JSON.parse(body))
  expect(first.query.bool).toEqual({ filter: [
    { term: { deleted: false } },
    { term: { sellerId: 'seller-1' } },
    { match: { customerName: { query: 'Rnia Chen', operator: 'and', fuzziness: 'AUTO' } } },
  ] })
  expect(next).toEqual({ ...first, search_after: firstPage.at(-1).sort })
})

test('a customer name filter narrows free-text search without replacing its ranking', async () => {
  const fetchImpl = jest.fn(async () => Response.json({ hits: { hits: [{ _id: 'order-1' }] } }))
  const search = createOrderSearchIndex({ url: 'https://search.example.test', fetchImpl })

  await expect(search.search('compas', undefined, 'Rina')).resolves.toEqual(['order-1'])

  const [, { body }] = fetchImpl.mock.calls[0]
  expect(JSON.parse(body)).toMatchObject({
    sort: ['_score', { orderId: 'asc' }],
    query: { bool: {
      must: [{ multi_match: { query: 'compas', fields: ['customerName', 'productName'], fuzziness: 'AUTO' } }],
      filter: [
        { term: { deleted: false } },
        { match: { customerName: { query: 'Rina', operator: 'and', fuzziness: 'AUTO' } } },
      ],
    } },
  })
})
