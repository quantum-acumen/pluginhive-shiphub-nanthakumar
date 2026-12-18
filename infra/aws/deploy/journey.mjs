import { constants, publicEncrypt, randomBytes, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const base = new URL(process.env.SHIPHUB_ORIGIN)
if (base.protocol !== 'https:' || base.username || base.password || base.origin !== base.href.replace(/\/$/, '')) {
  throw new Error('Set SHIPHUB_ORIGIN to the lab HTTPS origin.')
}
const [phase, correlationId = randomUUID(), orderId] = process.argv.slice(2)
if (!/^[a-zA-Z0-9._-]{1,128}$/.test(correlationId)) throw new Error('Invalid correlation ID.')

function parameter(name) {
  return execFileSync('aws', ['ssm', 'get-parameter', '--name', name, '--with-decryption', '--query', 'Parameter.Value', '--output', 'text'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

async function request(method, path, { token, body, idempotencyKey } = {}) {
  const response = await fetch(new URL(path, base), {
    method,
    headers: {
      'X-Correlation-ID': correlationId,
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) {
    const result = await response.json().catch(() => ({}))
    const code = /^[A-Z_]{1,60}$/.test(result.error?.code) ? result.error.code : 'HTTP_ERROR'
    throw new Error(method + ' ' + path + ' returned ' + response.status + ' (' + code + ').')
  }
  return response
}

const prefix = '/shiphub-day41/prod/api/'
function encrypt(publicKey, password, label) {
  return publicEncrypt({
    key: publicKey, format: 'der', type: 'spki', padding: constants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: 'sha256', oaepLabel: Buffer.from(JSON.stringify(label)),
  }, Buffer.from(password, 'utf16le')).toString('base64')
}

async function login(email, password, changeTemporaryPassword = false) {
  const index = await request('HEAD', '/')
  const publicKey = Buffer.from(index.headers.get('X-ShipHub-Login-Key'), 'base64')
  const sentAt = Date.now()
  const encryptedPassword = encrypt(publicKey, password, [sentAt, email])
  const response = await request('POST', '/api/v1/auth/login', { body: { email, sentAt, encryptedPassword } })
  const { token, passwordChangeToken } = await response.json()
  if (changeTemporaryPassword && passwordChangeToken) {
    const newPassword = randomBytes(24).toString('hex')
    await request('POST', '/api/v1/auth/password/change', {
      token: passwordChangeToken,
      body: {
        encryptedPassword: encrypt(publicKey, newPassword, [passwordChangeToken, 'new-password']),
        encryptedConfirmation: encrypt(publicKey, newPassword, [passwordChangeToken, 'confirm-password']),
      },
    })
    return login(email, newPassword)
  }
  if (!token) throw new Error('Login did not return a token.')
  return token
}

const admin = () => login(process.env.ADMIN_EMAIL.trim().toLowerCase(), parameter(prefix + 'admin-password'))
const orders = '/api/v1/orders'
if (phase === 'order') {
  const adminToken = await admin()
  const token = parameter(prefix + 'user-admin-api-key')
  const carrierPath = '/api/v1/carriers'
  const carriers = await (await request('GET', carrierPath, { token })).json()
  const carrier = carriers.data.find(({ code, isActive }) => code === 'parcelpost' && isActive) ??
    await (await request('POST', carrierPath, {
      token,
      body: { name: 'Day 41 ParcelPost', code: 'parcelpost', trackingUrlTemplate: 'https://example.test/track/{trackingNumber}' },
    })).json()
  const email = 'day41-' + randomUUID() + '@example.test'
  const password = randomBytes(24).toString('hex')
  const seller = await (await request('POST', '/api/v1/sellers', {
    token: adminToken, body: { name: 'Day 41 Seller', email, password, address: 'Austin, TX', carrierIds: [carrier.id] },
  })).json()
  const sellerToken = await login(email, password, true)
  const date = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)
  const order = await (await request('POST', orders, {
    token: sellerToken, idempotencyKey: correlationId,
    body: { customerName: 'Day 41 Customer', origin: 'Austin, TX', destination: 'Dallas, TX', shipmentDate: date(0),
      estimatedDelivery: date(5), packageCount: 1, weightKg: 2 },
  })).json()
  const path = orders + '/' + order.id
  const dimensions = { lengthCm: 30, widthCm: 20, heightCm: 10 }
  const quotes = await (await request('POST', path + '/rates', { token: sellerToken, body: { dimensions } })).json()
  if (!quotes.data[0]?.rateId) throw new Error('No eligible rate was returned.')
  await request('POST', path + '/rate', { token: sellerToken, body: { rateId: quotes.data[0].rateId, dimensions } })
  const label = await (await request('POST', path + '/shipments/labels', { token: sellerToken, body: {} })).json()
  if (label.status !== 'LabelCreated') throw new Error('Label did not reach LabelCreated.')
  console.log(JSON.stringify({ correlationId, orderId: order.id, sellerId: seller.id, carrierCode: label.carrierCode,
    trackingNumber: label.trackingNumber, status: label.status }))
} else if (phase === 'check') {
  if (!/^[a-f0-9]{24}$/i.test(orderId ?? '')) throw new Error('Pass the order ID printed by the order phase.')
  const token = await admin()
  for (let attempt = 0; attempt < 30; attempt++) {
    const shipment = await (await request('GET', orders + '/' + orderId + '/shipment', { token })).json()
    if (shipment.status === 'PickedUp') {
      const label = await request('GET', orders + '/' + orderId + '/shipment/documents/label?format=preview', { token })
      if (!(await label.json())) throw new Error('Tracking Service returned an empty label document.')
      console.log(JSON.stringify({ correlationId, orderId, status: shipment.status, labelDocument: 'read' }))
      process.exit(0)
    }
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  throw new Error('The order did not show the PickedUp carrier event before the deadline.')
} else {
  throw new Error('Usage: journey.mjs order [correlation-id] | check <correlation-id> <order-id>')
}
