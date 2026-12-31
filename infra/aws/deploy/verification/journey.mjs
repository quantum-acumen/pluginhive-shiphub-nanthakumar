import { constants, publicEncrypt, randomBytes, randomUUID } from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { io } from 'socket.io-client'
import { carrierEventKey } from '../../../../tracking-service/message.js'

const exec = promisify(execFile)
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

const prefix = '/shiphub-lab/runtime/api/'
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
async function createOrder() {
  const adminToken = await admin()
  const token = parameter(prefix + 'user-admin-api-key')
  const carrierPath = '/api/v1/carriers'
  const carriers = await (await request('GET', carrierPath, { token })).json()
  const carrier = carriers.data.find(({ code, isActive }) => code === 'parcelpost' && isActive) ??
    await (await request('POST', carrierPath, {
      token,
      body: { name: 'ParcelPost', code: 'parcelpost', trackingUrlTemplate: 'https://example.test/track/{trackingNumber}' },
    })).json()
  const email = 'verification-' + randomUUID() + '@example.test'
  const password = randomBytes(24).toString('hex')
  const seller = await (await request('POST', '/api/v1/sellers', {
    token: adminToken, body: { name: 'Verification Seller', email, password, address: 'Austin, TX', carrierIds: [carrier.id] },
  })).json()
  const sellerToken = await login(email, password, true)
  const date = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)
  const order = await (await request('POST', orders, {
    token: sellerToken, idempotencyKey: correlationId,
    body: { customerName: 'Verification Customer', origin: 'Austin, TX', destination: 'Dallas, TX', shipmentDate: date(0),
      estimatedDelivery: date(5), packageCount: 1, weightKg: 2 },
  })).json()
  const path = orders + '/' + order.id
  const dimensions = { lengthCm: 30, widthCm: 20, heightCm: 10 }
  const quotes = await (await request('POST', path + '/rates', { token: sellerToken, body: { dimensions } })).json()
  if (!quotes.data[0]?.rateId) throw new Error('No eligible rate was returned.')
  await request('POST', path + '/rate', { token: sellerToken, body: { rateId: quotes.data[0].rateId, dimensions } })
  const label = await (await request('POST', path + '/shipments/labels', { token: sellerToken, body: {} })).json()
  if (label.status !== 'LabelCreated') throw new Error('Label did not reach LabelCreated.')
  return { sellerToken, shipment: { correlationId, orderId: order.id, sellerId: seller.id, carrierCode: label.carrierCode,
    trackingNumber: label.trackingNumber, status: label.status } }
}

async function verifyDelivery() {
  const { sellerToken, shipment } = await createOrder()
  const path = orders + '/' + shipment.orderId + '/shipment'
  const socket = io(base.origin, { auth: { token: sellerToken }, transports: ['polling'], reconnection: false, timeout: 10_000 })
  let liveUpdate
  socket.on('shipment:status', (event) => {
    if (event.orderId === shipment.orderId && event.sellerId === shipment.sellerId && event.shipmentStatus === 'Delivered') {
      liveUpdate = event
    }
  })
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('connect_error', () => reject(new Error('Seller live subscription could not connect.')))
    })
    const expected = [['PICKED_UP', 'PickedUp'], ['IN_TRANSIT', 'InTransit'],
      ['OUT_FOR_DELIVERY', 'OutForDelivery'], ['DELIVERED', 'Delivered']]
    let deliveryEventId
    for (const [eventType, status] of expected) {
      let raw
      try {
        const submitted = await exec('bash', [fileURLToPath(new URL('../lab.sh', import.meta.url)), 'event',
          correlationId, shipment.carrierCode, shipment.trackingNumber, eventType], { encoding: 'utf8', timeout: 180_000 })
        raw = submitted.stdout
      } catch (error) {
        const detail = error.stderr?.trim().split('\n').at(-1)
        throw new Error('Private carrier task failed for ' + eventType + (detail ? ' (' + detail + ').' : '.'))
      }
      const submitted = raw.split('\n').find((line) => line.startsWith('{"correlationId"'))
      const eventId = JSON.parse(submitted ?? '{}').eventId
      if (!eventId) throw new Error('The private carrier task did not report an event ID.')
      deliveryEventId = eventId
      await until(async () => {
        const current = await (await request('GET', path, { token: sellerToken })).json()
        return current.status === status
      }, 'Shipment did not reach ' + status + ' before the deadline.')
    }
    await until(() => liveUpdate?.eventId === deliveryEventId && liveUpdate.orderStatus === 'Delivered',
      'Seller did not receive the matching Delivered event over Socket.IO.')
    let labelFailure
    await until(async () => {
      try {
        const label = await request('GET', path + '/documents/label?format=preview', { token: sellerToken })
        return Boolean(await label.json())
      } catch (error) {
        const status = / returned ((?:404|503) \([A-Z_]+\))\.$/.exec(error.message)
        if (status) {
          labelFailure = status[1]
          return false
        }
        throw error
      }
    }, () => 'The stored label document could not be read.' + (labelFailure ? ' Last response: ' + labelFailure + '.' : ''))
    const trackingEventId = carrierEventKey(shipment.carrierCode, { trackingNumber: shipment.trackingNumber, eventId: deliveryEventId })
    console.log(JSON.stringify({ correlationId, orderId: shipment.orderId, eventId: deliveryEventId, trackingEventId,
      status: 'Delivered', labelDocument: 'read', sellerNotification: 'received' }))
  } finally {
    socket.close()
  }
}

async function verifyMappls() {
  const adminToken = await admin()
  async function addressFor(token) {
    const response = await request('POST', '/api/v1/addresses/suggestions', { token, body: { query: 'Indiranagar Bengaluru' } })
    if (!response.headers.get('cache-control')?.includes('no-store')) throw new Error('Address lookup must be private and uncached.')
    const { items } = await response.json()
    const match = items?.find(({ countryCode, street, city, region, postalCode }) =>
      countryCode === 'IN' && street && city && region && /^[1-9]\d{5}$/.test(postalCode))
    if (!match) throw new Error('Mappls did not return a complete Indian address.')
    const { street, city, region, postalCode, countryCode } = match
    return { name: 'Mappls Verification', street, city, region, postalCode, countryCode }
  }

  const adminAddress = await addressFor(adminToken)
  const email = 'mappls-verification-' + randomUUID() + '@example.test'
  const password = randomBytes(24).toString('hex')
  const { id: sellerId } = await (await request('POST', '/api/v1/sellers', {
    token: adminToken, body: { name: 'Mappls Verification Seller', email, password },
  })).json()
  const drafts = []
  try {
    const sellerToken = await login(email, password, true)
    const sellerAddress = await addressFor(sellerToken)
    const { id: productId } = await (await request('POST', '/api/v1/products', {
      token: sellerToken, body: { name: 'Mappls Verification Product', category: 'Packaging' },
    })).json()
    const manual = { name: 'Manual Verification', street: 'Verification Street', street2: 'Unit 2', city: 'Chennai',
      region: 'Tamil Nadu', postalCode: '600001', countryCode: 'IN' }
    const date = new Date().toISOString().slice(0, 10)
    const query = `mutation ($input: CreateOrderInput!, $sellerId: ID, $key: String) {
      createOrder(input: $input, sellerId: $sellerId, idempotencyKey: $key) {
        id senderAddress { city region postalCode } receiverAddress { city region postalCode street2 }
      }
    }`
    for (const [role, token, senderAddress] of [['Admin', adminToken, adminAddress], ['Seller', sellerToken, sellerAddress]]) {
      const input = { customerName: 'Mappls Verification', origin: senderAddress.city, destination: manual.city,
        shipmentDate: date, estimatedDelivery: date, packageCount: 1, weightKg: 1, senderAddress, receiverAddress: manual,
        productId, productQuantity: 1, dimensions: { lengthCm: 30, widthCm: 20, heightCm: 10 } }
      const response = await request('POST', '/graphql', {
        token, body: { query, variables: { input, key: randomUUID(), ...(role === 'Admin' ? { sellerId } : {}) } },
      })
      const { data, errors } = await response.json()
      const order = data?.createOrder
      if (!order?.id) {
        const code = errors?.[0]?.extensions?.code
        throw new Error(role + ' order creation failed (' + (/^[A-Z_]+$/.test(code ?? '') ? code : 'GRAPHQL_ERROR') + ').')
      }
      drafts.push(order.id)
      if (!['city', 'region', 'postalCode'].every((key) => order.senderAddress[key] === senderAddress[key] &&
          order.receiverAddress[key] === manual[key]) || order.receiverAddress.street2 !== manual.street2) {
        throw new Error(role + ' saved address fields did not match the submitted addresses.')
      }
      console.log(role + ' Mappls lookup and order creation with a manual receiver address passed.')
    }
  } finally {
    const cleanup = await Promise.allSettled(drafts.map((id) => request('DELETE', orders + '/' + id, { token: adminToken })))
    await request('DELETE', '/api/v1/sellers/' + sellerId, { token: adminToken })
    if (cleanup.some(({ status }) => status === 'rejected')) throw new Error('Could not delete one or more verification orders.')
    console.log('Verification drafts removed and synthetic seller access disabled.')
  }
}

async function until(check, message) {
  const deadline = Date.now() + 60_000
  do {
    if (await check()) return
    await delay(2_000)
  } while (Date.now() < deadline)
  throw new Error(typeof message === 'function' ? message() : message)
}

if (phase === 'order') {
  console.log(JSON.stringify((await createOrder()).shipment))
} else if (phase === 'verify') {
  await verifyDelivery()
} else if (phase === 'mappls') {
  await verifyMappls()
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
  throw new Error('Usage: journey.mjs order [correlation-id] | verify <correlation-id> | mappls [correlation-id] | check <correlation-id> <order-id>')
}
