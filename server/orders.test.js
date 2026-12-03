import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createAppServer } from './index.js'

let server
let baseUrl

before(async () => {
  server = createAppServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
})

test('GET /orders returns the sample shipping orders', async () => {
  const response = await fetch(`${baseUrl}/orders`)
  const body = await response.json()

  assert.equal(response.status, 200)
  assert.equal(body.length, 3)
  assert.equal(body[0].orderNumber, 'SH-2026-001')
})

test('GET /orders/:id returns one order or a not-found error', async () => {
  const found = await fetch(`${baseUrl}/orders/shp-1001`)
  const order = await found.json()
  const missing = await fetch(`${baseUrl}/orders/not-a-shipment`)

  assert.equal(found.status, 200)
  assert.equal(order.customerName, 'Northstar Outfitters')
  assert.equal(missing.status, 404)
  assert.deepEqual(await missing.json(), { error: 'Order not found.' })
})

test('POST /orders validates input and stores valid orders in memory', async () => {
  const invalid = await fetch(`${baseUrl}/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ customerName: '   ', packageCount: 0 }),
  })
  const created = await fetch(`${baseUrl}/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      customerName: ' Acme Goods ',
      origin: ' Austin, TX ',
      destination: 'Dallas, TX',
      shipmentDate: '2026-12-10',
      estimatedDelivery: '2026-12-12',
      packageCount: 3,
      weightKg: 12.5,
    }),
  })
  const newOrder = await created.json()
  const stored = await fetch(`${baseUrl}/orders/${newOrder.id}`)

  assert.equal(invalid.status, 400)
  assert.equal((await invalid.json()).error, 'Order details are invalid.')
  assert.equal(created.status, 201)
  assert.equal(newOrder.customerName, 'Acme Goods')
  assert.equal(newOrder.status, 'Pending')
  assert.equal(stored.status, 200)
  assert.equal((await stored.json()).id, newOrder.id)
})

test('POST /orders rejects malformed JSON', async () => {
  const response = await fetch(`${baseUrl}/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"customerName":',
  })

  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), {
    error: 'Request body must contain valid JSON.',
  })
})
