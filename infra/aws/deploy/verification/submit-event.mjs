const [correlationId, carrierCode, trackingNumber, eventType = 'PICKED_UP'] = process.argv.slice(1)
const response = await fetch('http://carrier.shiphub-day41.internal:4010/events', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Api-Key': process.env.CARRIER_MOCK_API_KEY,
    'X-Correlation-ID': correlationId,
  },
  body: JSON.stringify({ carrierCode, trackingNumber, eventType }),
  signal: AbortSignal.timeout(10_000),
})
if (response.status !== 202) throw new Error('Carrier event returned HTTP ' + response.status)
const { eventId } = await response.json()
console.log(JSON.stringify({ correlationId, eventId, status: response.status }))
