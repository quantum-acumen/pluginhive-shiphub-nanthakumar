import exec from 'k6/execution'
import { loadTest } from './k6.mjs'
import { dimensions } from './settings.mjs'

const test = loadTest('rates')
const { orders } = test.fixture
const tokens = (__ENV.SHIPHUB_LOAD_SELLER_TOKENS ?? '').split(',')
if (!Array.isArray(orders) || !orders.length || !orders.every(({ id, seller }) =>
  /^[0-9a-f]{24}$/.test(id) && Number.isInteger(seller) && seller >= 0 && tokens[seller])) {
  throw new Error('Provide pending order fixtures and matching SHIPHUB_LOAD_SELLER_TOKENS.')
}

export const options = test.options
export const handleSummary = test.summary

export default function () {
  if (!test.scheduled()) return
  const { id, seller } = orders[exec.scenario.iterationInTest % orders.length]
  test.post('/api/v1/orders/' + id + '/rates', JSON.stringify({ dimensions }),
    { Authorization: 'Bearer ' + tokens[seller] },
    (status, result) => status === 200 && Array.isArray(result?.data) && result.data.some((quote) => quote?.rateId))
}
