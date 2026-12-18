import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { carrierProfiles } from '../rates.js'

const mockCarrierCodes = carrierProfiles.map(({ code }) => code).sort()
const serverFile = fileURLToPath(new URL('../server.js', import.meta.url))
const apiKey = 'api-key-api-key-api-key-api-key-0001'
const adminKey = 'admin-key-admin-key-admin-key-admin-0002'
const webhookSecret = 'webhook-secret-webhook-secret-0003'

const shipment = {
  origin: 'Austin',
  destination: 'Boston',
  weightKg: 5,
  packageCount: 1,
  dimensions: { lengthCm: 30, widthCm: 20, heightCm: 10 },
}

async function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

async function startCarrier(extraEnv, webhookUrl = 'http://127.0.0.1:9/hook') {
  const port = await freePort()
  const child = spawn(process.execPath, [serverFile], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      HOST: '127.0.0.1',
      LOG_LEVEL: 'silent',
      CARRIER_MOCK_API_KEY: apiKey,
      CARRIER_WEBHOOK_SECRET: webhookSecret,
      SHIPHUB_WEBHOOK_URL: webhookUrl,
      ...extraEnv,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const exit = new Promise((resolve) => child.on('exit', (code) => resolve(code)))
  const base = `http://127.0.0.1:${port}`
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      if ((await fetch(`${base}/health`)).ok) return { base, port, child, exit, stderr: () => stderr }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`carrier did not start: ${stderr}`)
}

const asApi = { 'x-api-key': apiKey, 'content-type': 'application/json' }
const asAdmin = { 'x-admin-key': adminKey, 'content-type': 'application/json' }
const post = (base, path, body, headers = asApi) =>
  fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) })
const addRule = (base, rule) => post(base, '/admin/faults', rule, asAdmin)
const clearRules = (base) => fetch(base + '/admin/faults', { method: 'DELETE', headers: asAdmin })

function rawRequest(port, payload) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(payload))
    let data = ''
    socket.on('data', (chunk) => (data += chunk))
    socket.on('error', () => {})
    socket.on('close', () => resolve(data.split('\r\n')[0]))
    setTimeout(() => socket.destroy(), 2000)
  })
}

describe('fault simulation disabled (default)', () => {
  let carrier
  before(async () => (carrier = await startCarrier({})))
  after(() => carrier.child.kill())

  it('does not expose the admin endpoints', async () => {
    for (const headers of [asApi, asAdmin, {}]) {
      const response = await fetch(`${carrier.base}/admin/faults`, { headers })
      assert.ok([401, 404].includes(response.status))
      assert.notEqual(response.status, 200)
    }
    const withKey = await fetch(`${carrier.base}/admin/faults`, { headers: asApi })
    assert.equal(withKey.status, 404)
    const created = await post(carrier.base, '/admin/faults', { mode: 'unavailable' }, asApi)
    assert.equal(created.status, 404)
  })

  it('serves rates normally and adds no fault markers', async () => {
    const response = await post(carrier.base, '/rates', shipment)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-fault-simulated'), null)
    const body = await response.json()
    assert.deepEqual(body.rates.map(({ carrierCode }) => carrierCode).sort(), mockCarrierCodes)
    assert.equal(body.unavailableCarriers, undefined)
  })

  it('probes configured transport without legacy weight limits and labels a confirmed service', async () => {
    const carrierCode = 'parcelpost'
    const heavy = { ...shipment, weightKg: 50 }
    const legacy = await post(carrier.base, '/rates', { ...heavy, carrierCode })
    assert.deepEqual((await legacy.json()).rates, [])
    const probe = await post(carrier.base, '/rates', { ...heavy, carrierCode, availabilityOnly: true })
    assert.deepEqual(await probe.json(), { available: true })
    const configuredService = { carrierCode, serviceName: 'Configured Freight' }
    const input = { ...heavy, configuredService, orderNumber: 'SH-2026-ABCD1234', rateId: 'RATE-0123456789abcdef' }
    const unauthenticated = await post(carrier.base, '/labels', input, { 'content-type': 'application/json' })
    assert.equal(unauthenticated.status, 401)
    const response = await post(carrier.base, '/labels', input)
    assert.equal(response.status, 201)
    const label = await response.json()
    assert.equal(label.serviceName, configuredService.serviceName)
    assert.equal(label.rateId, input.rateId)
  })
})

describe('configuration', () => {
  it('refuses to start with faults enabled but no admin key', async () => {
    const port = await freePort()
    const child = spawn(process.execPath, [serverFile], {
      env: { PATH: process.env.PATH, PORT: String(port), CARRIER_FAULTS_ENABLED: 'true', CARRIER_MOCK_API_KEY: apiKey, CARRIER_WEBHOOK_SECRET: webhookSecret, SHIPHUB_WEBHOOK_URL: 'http://127.0.0.1:9/h' },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (c) => (stderr += c))
    const code = await new Promise((resolve) => child.on('exit', resolve))
    assert.notEqual(code, 0)
    assert.match(stderr, /CARRIER_FAULT_ADMIN_KEY is required/)
  })

  it('refuses an admin key equal to the API key', async () => {
    const port = await freePort()
    const child = spawn(process.execPath, [serverFile], {
      env: { PATH: process.env.PATH, PORT: String(port), CARRIER_FAULTS_ENABLED: 'true', CARRIER_FAULT_ADMIN_KEY: apiKey, CARRIER_MOCK_API_KEY: apiKey, CARRIER_WEBHOOK_SECRET: webhookSecret, SHIPHUB_WEBHOOK_URL: 'http://127.0.0.1:9/h' },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (c) => (stderr += c))
    const code = await new Promise((resolve) => child.on('exit', resolve))
    assert.notEqual(code, 0)
    assert.match(stderr, /must differ from CARRIER_MOCK_API_KEY/)
  })

  it('rejects a non-boolean CARRIER_FAULTS_ENABLED', async () => {
    const port = await freePort()
    const child = spawn(process.execPath, [serverFile], {
      env: { PATH: process.env.PATH, PORT: String(port), CARRIER_FAULTS_ENABLED: 'yes', CARRIER_MOCK_API_KEY: apiKey, CARRIER_WEBHOOK_SECRET: webhookSecret, SHIPHUB_WEBHOOK_URL: 'http://127.0.0.1:9/h' },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (c) => (stderr += c))
    const code = await new Promise((resolve) => child.on('exit', resolve))
    assert.notEqual(code, 0)
    assert.match(stderr, /must be true or false/)
  })
})

describe('fault simulation enabled', () => {
  let carrier
  let sink
  const webhooks = []
  before(async () => {
    sink = createServer((request, response) => {
      let body = ''
      request.on('data', (c) => (body += c))
      request.on('end', () => {
        webhooks.push({ url: request.url, body, signature: request.headers['x-carrier-signature'], correlationId: request.headers['x-correlation-id'] })
        response.writeHead(200).end()
      })
    })
    await new Promise((resolve) => sink.listen(0, '127.0.0.1', resolve))
    carrier = await startCarrier(
      { CARRIER_FAULTS_ENABLED: 'true', CARRIER_FAULT_ADMIN_KEY: adminKey },
      `http://127.0.0.1:${sink.address().port}/hooks`,
    )
  })
  after(() => {
    carrier.child.kill()
    sink.close()
  })

  it('requires the admin key, and the API key is not enough', async () => {
    const noKey = await fetch(`${carrier.base}/admin/faults`)
    assert.equal(noKey.status, 401)
    const apiOnly = await fetch(`${carrier.base}/admin/faults`, { headers: { 'x-admin-key': apiKey } })
    assert.equal(apiOnly.status, 401)
    const wrong = await fetch(`${carrier.base}/admin/faults`, { headers: { 'x-admin-key': 'x'.repeat(40) } })
    assert.equal(wrong.status, 401)
    const adminOnApi = await post(carrier.base, '/rates', shipment, { 'x-api-key': adminKey, 'content-type': 'application/json' })
    assert.equal(adminOnApi.status, 401)
    const ok = await fetch(`${carrier.base}/admin/faults`, { headers: asAdmin })
    assert.equal(ok.status, 200)
  })

  it('validates rules and reports every problem', async () => {
    const response = await addRule(carrier.base, { mode: 'slow', delayMs: 999999, extra: true, probability: 5 })
    assert.equal(response.status, 400)
    const { error } = await response.json()
    assert.equal(error.code, 'INVALID_FAULT_RULE')
    assert.equal(error.details.length, 3)
    const notJson = await fetch(`${carrier.base}/admin/faults`, { method: 'POST', headers: asAdmin, body: 'nope' })
    assert.equal(notJson.status, 400)
    const wrongMethod = await fetch(`${carrier.base}/admin/faults`, { method: 'PUT', headers: asAdmin, body: '{}' })
    assert.equal(wrongMethod.status, 405)
  })

  it('simulates a 503 outage with Retry-After, then recovers when cleared', async () => {
    const created = await (await addRule(carrier.base, { mode: 'unavailable', retryAfterSeconds: 7 })).json()
    const failed = await post(carrier.base, '/rates', shipment)
    assert.equal(failed.status, 503)
    assert.equal(failed.headers.get('retry-after'), '7')
    assert.equal(failed.headers.get('x-fault-simulated'), created.id)
    assert.equal((await failed.json()).error.code, 'CARRIER_UNAVAILABLE')
    assert.equal((await fetch(`${carrier.base}/health`)).status, 200) // health is never faulted
    assert.equal((await fetch(`${carrier.base}/admin/faults/${created.id}`, { method: 'DELETE', headers: asAdmin })).status, 200)
    assert.equal((await post(carrier.base, '/rates', shipment)).status, 200)
    assert.equal((await fetch(`${carrier.base}/admin/faults/${created.id}`, { method: 'DELETE', headers: asAdmin })).status, 404)
  })

  it('simulates 5xx errors and rate limiting', async () => {
    await addRule(carrier.base, { mode: 'error', status: 502, endpoint: 'rates' })
    assert.equal((await post(carrier.base, '/rates', shipment)).status, 502)
    await clearRules(carrier.base)
    await addRule(carrier.base, { mode: 'rate_limited', retryAfterSeconds: 3 })
    const limited = await post(carrier.base, '/rates', shipment)
    assert.equal(limited.status, 429)
    assert.equal(limited.headers.get('retry-after'), '3')
    await clearRules(carrier.base)
  })

  it('fails only the requested number of times', async () => {
    await addRule(carrier.base, { mode: 'unavailable', times: 2 })
    const statuses = []
    for (let i = 0; i < 4; i += 1) statuses.push((await post(carrier.base, '/rates', shipment)).status)
    assert.deepEqual(statuses, [503, 503, 200, 200])
    const [rule] = (await (await fetch(`${carrier.base}/admin/faults`, { headers: asAdmin })).json()).rules
    assert.equal(rule.triggered, 2)
    await clearRules(carrier.base)
  })

  it('applies probability (0.5 over 60 calls is neither never nor always)', async () => {
    await addRule(carrier.base, { mode: 'unavailable', probability: 0.5 })
    let failures = 0
    for (let i = 0; i < 60; i += 1) if ((await post(carrier.base, '/rates', shipment)).status === 503) failures += 1
    assert.ok(failures > 5 && failures < 55, `failures=${failures}`)
    await clearRules(carrier.base)
  })

  it('models a single-carrier outage on /rates as a partial result', async () => {
    await addRule(carrier.base, { mode: 'timeout', carrierCode: 'swiftship', endpoint: 'rates' })
    const response = await post(carrier.base, '/rates', shipment)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.deepEqual(body.rates.map((r) => r.carrierCode).sort(), mockCarrierCodes.filter((code) => code !== 'swiftship'))
    assert.deepEqual(body.unavailableCarriers, [{ carrierCode: 'swiftship', reason: 'timeout' }])
    await clearRules(carrier.base)
  })

  it('fails label creation only for the faulted carrier', async () => {
    const { rates } = await (await post(carrier.base, '/rates', shipment)).json()
    const swift = rates.find((r) => r.carrierCode === 'swiftship')
    const parcel = rates.find((r) => r.carrierCode === 'parcelpost')
    await addRule(carrier.base, { mode: 'unavailable', carrierCode: 'swiftship', endpoint: 'labels' })
    const label = (rate) => post(carrier.base, '/labels', { ...shipment, orderNumber: 'SH-2026-ABCD1234', rateId: rate.rateId })
    assert.equal((await label(swift)).status, 503)
    assert.equal((await label(parcel)).status, 201)
    await clearRules(carrier.base)
  })

  it('adds latency with "slow" but still returns the real answer', async () => {
    await addRule(carrier.base, { mode: 'slow', delayMs: 700 })
    const started = Date.now()
    const response = await post(carrier.base, '/rates', shipment)
    assert.ok(Date.now() - started >= 650)
    assert.equal(response.status, 200)
    const { rates } = await response.json()
    assert.deepEqual(rates.map(({ carrierCode }) => carrierCode).sort(), mockCarrierCodes)
    await clearRules(carrier.base)
  })

  it('hangs on "timeout" so the client times out, and the server stays healthy', async () => {
    await addRule(carrier.base, { mode: 'timeout', delayMs: 3000 })
    const started = Date.now()
    await assert.rejects(
      fetch(`${carrier.base}/rates`, { method: 'POST', headers: asApi, body: JSON.stringify(shipment), signal: AbortSignal.timeout(500) }),
      (error) => error.name === 'TimeoutError',
    )
    assert.ok(Date.now() - started < 2000)
    assert.equal((await fetch(`${carrier.base}/health`)).status, 200)
    await clearRules(carrier.base)
  })

  it('drops the connection for "connection_reset"', async () => {
    await addRule(carrier.base, { mode: 'connection_reset' })
    await assert.rejects(post(carrier.base, '/rates', shipment), (error) => error instanceof TypeError)
    await clearRules(carrier.base)
  })

  it('returns a truncated body for "malformed_response"', async () => {
    await addRule(carrier.base, { mode: 'malformed_response' })
    const response = await post(carrier.base, '/rates', shipment)
    assert.equal(response.status, 200)
    await assert.rejects(response.json(), SyntaxError)
    await clearRules(carrier.base)
  })

  it('simulates failing event intake without delivering a webhook', async () => {
    webhooks.length = 0
    const event = { carrierCode: 'parcelpost', trackingNumber: 'TRK-1', eventType: 'IN_TRANSIT' }
    await addRule(carrier.base, { mode: 'unavailable', endpoint: 'events', carrierCode: 'parcelpost' })
    assert.equal((await post(carrier.base, '/events', event)).status, 503)
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(webhooks.length, 0)
    await clearRules(carrier.base)
    assert.equal((await post(carrier.base, '/events', event, { ...asApi, 'x-correlation-id': 'day41-test' })).status, 202)
    for (let i = 0; i < 30 && webhooks.length === 0; i += 1) await new Promise((r) => setTimeout(r, 50))
    assert.equal(webhooks.length, 1)
    assert.equal(webhooks[0].url, '/hooks/parcelpost')
    assert.equal(webhooks[0].correlationId, 'day41-test')
    assert.equal(webhooks[0].signature, createHmac('sha256', webhookSecret).update(webhooks[0].body).digest('hex'))
  })

  it('caps the number of active rules at 20', async () => {
    await clearRules(carrier.base)
    for (let i = 0; i < 20; i += 1) assert.equal((await addRule(carrier.base, { mode: 'slow', delayMs: 1, endpoint: 'events' })).status, 201)
    const over = await addRule(carrier.base, { mode: 'slow', delayMs: 1 })
    assert.equal(over.status, 409)
    assert.equal((await over.json()).error.code, 'FAULT_LIMIT_REACHED')
    await clearRules(carrier.base)
  })

  it('does not leak the admin key into logs or responses', async () => {
    const list = await (await fetch(`${carrier.base}/admin/faults`, { headers: asAdmin })).text()
    assert.equal(list.includes(adminKey), false)
    assert.equal(carrier.stderr().includes(adminKey), false)
  })
})

describe('hardening (applies with or without fault simulation)', () => {
  let carrier
  before(async () => (carrier = await startCarrier({})))
  after(() => carrier.child.kill())

  it('survives malformed request targets and Host headers instead of crashing', async () => {
    assert.match(await rawRequest(carrier.port, 'GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'), /400/)
    assert.match(await rawRequest(carrier.port, 'GET /health HTTP/1.1\r\nHost: [\r\nConnection: close\r\n\r\n'), /200/)
    assert.equal((await fetch(`${carrier.base}/health`)).status, 200)
    assert.equal(await Promise.race([carrier.exit, new Promise((r) => setTimeout(() => r('running'), 100))]), 'running')
  })

  it('delivers a 413 for oversize bodies (declared and undeclared length)', async () => {
    const big = JSON.stringify({ pad: 'x'.repeat(200_000) })
    const declared = await fetch(`${carrier.base}/rates`, { method: 'POST', headers: asApi, body: big })
    assert.equal(declared.status, 413)
    assert.equal((await declared.json()).error.code, 'REQUEST_TOO_LARGE')

    let finishUpload
    let responseReceived = false
    const chunkedPromise = fetch(`${carrier.base}/rates`, {
      method: 'POST',
      headers: asApi,
      duplex: 'half',
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(big))
          finishUpload = () => controller.close()
        },
      }),
    }).then((response) => {
      responseReceived = true
      return response
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(responseReceived, false, 'waits for the oversized upload to finish before replying')
    finishUpload()
    const chunked = await chunkedPromise
    assert.equal(chunked.status, 413)
    assert.equal((await chunked.json()).error.code, 'REQUEST_TOO_LARGE')
  })

  it('answers unknown routes with 404 rather than a JSON-parse 400', async () => {
    const response = await fetch(`${carrier.base}/nope`, { headers: asApi })
    assert.equal(response.status, 404)
    assert.equal((await response.json()).error.code, 'NOT_FOUND')
  })

  it('still rejects missing or wrong API keys', async () => {
    assert.equal((await post(carrier.base, '/rates', shipment, {})).status, 401)
    assert.equal((await post(carrier.base, '/rates', shipment, { 'x-api-key': 'wrong' })).status, 401)
  })

  it('sets no-store and nosniff headers', async () => {
    const response = await post(carrier.base, '/rates', shipment)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  })

  it('validates occurredAt on events', async () => {
    const base = { carrierCode: 'parcelpost', trackingNumber: 'TRK-1', eventType: 'IN_TRANSIT' }
    for (const occurredAt of [{ a: 1 }, 'not a date', 'x'.repeat(100), 42]) {
      assert.equal((await post(carrier.base, '/events', { ...base, occurredAt })).status, 400)
    }
    assert.equal((await post(carrier.base, '/events', { ...base, occurredAt: '2026-12-01T10:00:00Z' })).status, 202)
  })
})
