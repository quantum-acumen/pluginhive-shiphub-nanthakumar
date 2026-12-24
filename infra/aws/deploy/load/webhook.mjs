import exec from 'k6/execution'
import crypto from 'k6/crypto'
import { loadTest } from './k6.mjs'

const test = loadTest('webhook')
const { shipments } = test.fixture
const secret = __ENV.CARRIER_WEBHOOK_SECRET
if (!secret || !Array.isArray(shipments) || shipments.length < test.iterations ||
    !shipments.every(({ carrierCode, trackingNumber }) =>
      carrierCode === 'parcelpost' && typeof trackingNumber === 'string' && trackingNumber.length > 0) ||
    new Set(shipments.map(({ trackingNumber }) => trackingNumber)).size !== shipments.length) {
  throw new Error('Provide CARRIER_WEBHOOK_SECRET and one fresh ParcelPost shipment per scheduled webhook.')
}
export const options = test.options
export const handleSummary = test.summary

export default function () {
  if (!test.scheduled()) return
  const index = test.stages[exec.scenario.name].offset + exec.scenario.iterationInTest
  const { carrierCode, trackingNumber } = shipments[index]
  const eventId = 'performance-' + __ENV.SHIPHUB_LOAD_RUN + '-' + index
  const body = JSON.stringify({ eventId, carrierCode, trackingNumber, eventType: 'PICKED_UP',
    occurredAt: new Date().toISOString() })
  const signature = crypto.hmac('sha256', secret, body, 'hex')
  test.post('/api/v1/webhooks/carriers/' + carrierCode, body, { 'X-Carrier-Signature': signature },
    (status, result) => status === 202 && result?.accepted === true && result.eventId === eventId)
}
