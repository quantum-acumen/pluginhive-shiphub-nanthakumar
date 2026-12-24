import { constants, createPublicKey, publicEncrypt, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { dimensions, labOrigin, plan } from './settings.mjs'

const [directory, profile, ...flags] = process.argv.slice(2)
if (!directory || !profile || flags.some((flag) => flag !== '--rates-only')) {
  throw new Error('Usage: node seed.mjs <new private directory> <profile> [--rates-only]')
}
const origin = labOrigin(process.env.SHIPHUB_LOAD_ORIGIN)
const admin = process.env.USER_ADMIN_API_KEY
if (!admin) throw new Error('Set USER_ADMIN_API_KEY from the isolated lab.')
const { iterations } = plan('webhook', profile)
const shipmentCount = flags.includes('--rates-only') ? 0 : iterations
const ordersPath = '/api/v1/orders'
const correlation = 'performance-seed-' + randomUUID()

async function request(method, path, { token, body, idempotencyKey, documentPending = false } = {}) {
  let response
  try {
    response = await fetch(origin + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'X-Correlation-ID': correlation,
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new Error('Fixture request could not reach the lab.')
  }
  if (documentPending && (response.status === 404 || response.status === 503)) return null
  if (!response.ok) throw new Error('Fixture request ' + method + ' failed with HTTP ' + response.status + '.')
  if (method === 'HEAD') return response.headers
  return response.status === 204 ? null : response.json()
}

function encrypt(key, password, label) {
  return publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: 'sha256', oaepLabel: Buffer.from(JSON.stringify(label)) },
  Buffer.from(password, 'utf16le')).toString('base64')
}

async function login(key, email, password) {
  const sentAt = Date.now()
  return request('POST', '/api/v1/auth/login', {
    body: { email, sentAt, encryptedPassword: encrypt(key, password, [sentAt, email]) },
  })
}

async function createSeller(carrierId, key) {
  const email = correlation + '-' + randomBytes(3).toString('hex') + '@example.test'
  const password = randomBytes(24).toString('hex')
  await request('POST', '/api/v1/sellers', { token: admin,
    body: { name: 'Load Test Seller', email, password, address: 'Austin, TX', carrierIds: [carrierId] } })
  const loginResult = await login(key, email, password)
  if (loginResult.token) return loginResult.token
  const temporary = loginResult.passwordChangeToken
  if (!temporary) throw new Error('Fixture seller login did not return a session.')
  const newPassword = randomBytes(24).toString('hex')
  await request('POST', '/api/v1/auth/password/change', { token: temporary,
    body: { encryptedPassword: encrypt(key, newPassword, [temporary, 'new-password']),
      encryptedConfirmation: encrypt(key, newPassword, [temporary, 'confirm-password']) } })
  const { token } = await login(key, email, newPassword)
  if (!token) throw new Error('Fixture seller login did not return a session.')
  return token
}

const date = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)
async function createOrder(token) {
  return request('POST', ordersPath, { token, idempotencyKey: randomUUID(), body: {
    customerName: 'Load Test Customer', origin: 'Austin, TX', destination: 'Dallas, TX',
    shipmentDate: date(0), estimatedDelivery: date(5), packageCount: 1, weightKg: 2,
  } })
}

await mkdir(directory, { mode: 0o700 })
const carriers = await request('GET', '/api/v1/carriers', { token: admin })
const carrier = carriers.data.find(({ code, isActive }) => code === 'parcelpost' && isActive)
if (!carrier) throw new Error('The isolated lab must have the active ParcelPost mock carrier.')
const headers = await request('HEAD', '/')
const key = createPublicKey({ key: Buffer.from(headers.get('X-ShipHub-Login-Key'), 'base64'), format: 'der', type: 'spki' })
const existingTokens = process.env.SHIPHUB_LOAD_SELLER_TOKENS?.split(',') ?? []
if (existingTokens.length && (existingTokens.length !== 2 || existingTokens.some((token) => !token))) {
  throw new Error('Provide exactly two existing seller sessions.')
}
const tokens = []
const orders = []
for (let seller = 0; seller < 2; seller++) {
  const token = existingTokens[seller] ?? await createSeller(carrier.id, key)
  tokens.push(token)
  for (let item = 0; item < 4; item++) {
    const order = await createOrder(token)
    orders.push({ id: order.id, seller })
  }
  const quote = await request('POST', ordersPath + '/' + orders.at(-1).id + '/rates', { token, body: { dimensions } })
  if (!quote.data?.some(({ carrierCode, rateId }) => carrierCode === 'parcelpost' && rateId)) {
    throw new Error('Fixture seller did not receive a ParcelPost rate.')
  }
}

async function createShipment(index) {
  const token = tokens[index % tokens.length]
  const order = await createOrder(token)
  const path = ordersPath + '/' + order.id
  const quote = await request('POST', path + '/rates', { token, body: { dimensions } })
  const rate = quote.data.find(({ carrierCode }) => carrierCode === 'parcelpost')
  if (!rate) throw new Error('Fixture shipment has no ParcelPost rate.')
  await request('POST', path + '/rate', { token, body: { rateId: rate.rateId, dimensions } })
  const label = await request('POST', path + '/shipments/labels', { token, body: {} })
  if (label.status !== 'LabelCreated' || label.carrierCode !== 'parcelpost' || !label.trackingNumber) {
    throw new Error('Fixture shipment did not receive its mock label.')
  }
  return { orderId: order.id, seller: index % tokens.length,
    carrierCode: label.carrierCode, trackingNumber: label.trackingNumber }
}
const shipments = []
for (let start = 0; start < shipmentCount; start += 4) {
  const count = Math.min(4, shipmentCount - start)
  shipments.push(...await Promise.all(Array.from({ length: count }, (_, index) => createShipment(start + index))))
}
const finalShipments = shipments.slice(-4)
if (finalShipments.length) {
  const deadline = Date.now() + 60_000
  let pending = finalShipments
  while (pending.length && Date.now() < deadline) {
    const ready = await Promise.all(pending.map(({ orderId, seller }) => request('GET',
      ordersPath + '/' + orderId + '/shipment/documents/label?format=preview',
      { token: tokens[seller], documentPending: true })))
    pending = pending.filter((_, index) => !ready[index])
    if (pending.length) await delay(1000)
  }
  if (pending.length) throw new Error('Fixture label documents did not finish processing before the test.')
}
await writeFile(join(directory, 'fixtures.json'), JSON.stringify({ orders, shipments }) + '\n', { mode: 0o600 })
await writeFile(join(directory, 'tokens'), tokens.join(',') + '\n', { mode: 0o600 })
console.log('Created ' + orders.length + ' rate orders and ' + shipments.length + ' labeled shipments.')
