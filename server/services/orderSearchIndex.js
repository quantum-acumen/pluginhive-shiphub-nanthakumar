import { HttpError } from '../errors.js'
import { logger } from '../logger.js'

const index = 'orders'
const orderSearchWindow = 1000

const definition = {
  settings: { number_of_shards: 1, number_of_replicas: 0, refresh_interval: '1s' },
  mappings: {
    dynamic: 'strict',
    properties: {
      orderId: { type: 'keyword' },
      orderNumber: { type: 'keyword' },
      sellerId: { type: 'keyword' },
      status: { type: 'keyword' },
      customerName: { type: 'text', analyzer: 'standard' },
      productName: { type: 'text', analyzer: 'standard' },
      deleted: { type: 'boolean' },
    },
  },
}

export function createOrderSearchIndex({ url, fetchImpl = fetch }) {
  async function request(path, { method = 'GET', json, ndjson } = {}) {
    const response = await fetchImpl(`${url}/${index}${path}`, {
      method,
      ...(json ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json) } : {}),
      ...(ndjson ? { headers: { 'Content-Type': 'application/x-ndjson' }, body: ndjson } : {}),
      signal: AbortSignal.timeout(5000),
    })
    const body = await response.json()
    if (!response.ok) {
      const error = new Error('OpenSearch request failed.')
      error.status = response.status
      error.code = body.error?.type
      throw error
    }
    return body
  }

  const getSettings = () => request('/_settings?flat_settings=true')

  async function searchHits({ sellerId, text, customerName, after }) {
    const filters = [{ term: { deleted: false } }]
    if (sellerId) filters.push({ term: { sellerId } })
    if (customerName) {
      filters.push({ match: { customerName: { query: customerName, operator: 'and', fuzziness: 'AUTO' } } })
    }
    const result = await request('/_search?allow_partial_search_results=false', {
      method: 'POST',
      json: {
        size: orderSearchWindow,
        track_total_hits: false,
        _source: false,
        sort: text ? ['_score', { orderId: 'asc' }] : [{ orderId: 'asc' }],
        ...(after ? { search_after: after } : {}),
        query: { bool: {
          ...(text ? { must: [{ multi_match: { query: text, fields: ['customerName', 'productName'], fuzziness: 'AUTO' } }] } : {}),
          filter: filters,
        } },
      },
    })
    if (result.timed_out) throw new Error('OpenSearch query timed out.')
    return result.hits.hits
  }

  return {
    async ensureIndex() {
      let result
      try {
        result = await getSettings()
      } catch (error) {
        if (error.status !== 404) throw error
        try {
          await request('', { method: 'PUT', json: definition })
        } catch (createError) {
          if (createError.code !== 'resource_already_exists_exception') throw createError
        }
        result = await getSettings()
      }
      return result[index].settings['index.uuid']
    },
    async writeBatch(records) {
      const lines = records.flatMap((record) => {
        const id = String(record._id)
        const document = record.deleted ? { orderId: id, deleted: true } : {
          orderId: id,
          deleted: false,
          orderNumber: record.orderNumber,
          sellerId: record.sellerId,
          status: record.orderStatus,
          customerName: record.customerName,
          productName: record.productName,
        }
        return [
          // Legacy order revisions start at zero. Keep OpenSearch versions positive.
          { index: { _id: id, version: record.orderRevision + 1, version_type: 'external_gte' } },
          document,
        ]
      })
      const { items } = await request('/_bulk?refresh=wait_for', {
        method: 'POST',
        ndjson: `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
      })
      return items.map(({ index: item }) => item.status)
    },
    async search(text, sellerId, customerName) {
      const hits = await searchHits({ text, sellerId, customerName })
      return hits.map((hit) => hit._id)
    },
    async searchCustomerName(customerName, sellerId) {
      const ids = []
      let after
      // Name filters retain MongoDB ordering and counts across the complete set of index matches.
      for (;;) {
        const hits = await searchHits({ customerName, sellerId, after })
        for (const hit of hits) ids.push(hit._id)
        if (hits.length < orderSearchWindow) return ids
        after = hits.at(-1).sort
        if (!after?.length) throw new Error('OpenSearch did not return a search cursor.')
      }
    },
  }
}

export async function findOrderSearchIds(searchIndex, { text, customerName, sellerId }) {
  const unavailable = () => new HttpError(503, 'ORDER_SEARCH_UNAVAILABLE',
    text ? 'Free-text order search is unavailable.' : 'Customer name search is unavailable.')
  if (!searchIndex) throw unavailable()
  try {
    return text
      ? await searchIndex.search(text, sellerId, customerName)
      : await searchIndex.searchCustomerName(customerName, sellerId)
  } catch (error) {
    logger.warn('OpenSearch query failed', { code: error.status ?? error.name })
    throw unavailable()
  }
}
