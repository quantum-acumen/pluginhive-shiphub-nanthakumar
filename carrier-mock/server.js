import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { loadCarrierConfig } from './config.js'
import { createFaultRegistry, faultLimits } from './faults.js'
import { configureLogger, logger } from './logger.js'
import { carrierProfiles, calculateRates, createMockLabel, validateShipment } from './rates.js'
import { deliverWebhook } from './webhooks.js'
import { SpanKind } from '@opentelemetry/api'
import { currentTraceFields, injectTrace, startSpan, startTracing, stopTracing } from '../observability/tracing.js'
import { loopbackAddresses, recordOperationFailure, recordVerifiedDelivery, renderMetrics } from '../observability/metrics.js'

await startTracing('carrier-mock')

const config = loadCarrierConfig()
configureLogger(config.logLevel, [
  config.apiKey,
  config.webhookSecret,
  config.faultAdminKey,
])
const faults = createFaultRegistry()
const eventTypes = [
  'PICKED_UP',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'EXCEPTION',
  'CANCELLED',
]

function send(response, status, body, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    // After a 413 the unread request body is abandoned, so close the connection.
    ...(status === 413 ? { Connection: 'close' } : {}),
    ...headers,
  })
  response.end(JSON.stringify(body))
}

function parseJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    let discardBytes = 0
    let oversized = Number(request.headers['content-length']) > config.maximumRequestBytes
    let settled = false
    let drainTimer
    const maxDiscardBytes = 1024 * 1024
    const finishTooLarge = () => {
      if (settled) return
      settled = true
      clearTimeout(drainTimer)
      reject(Object.assign(new Error('Request body is too large.'), { status: 413 }))
    }
    const markTooLarge = () => {
      if (oversized) return
      oversized = true
      chunks.length = 0
      // Give a normal upload time to finish so its 413 response does not race
      // the client's final TCP packets. Bound the drain for slow or huge bodies.
      drainTimer = setTimeout(finishTooLarge, 10_000)
      request.resume()
    }
    request.on('data', (chunk) => {
      if (settled) return
      if (oversized) {
        discardBytes += chunk.length
        if (discardBytes > maxDiscardBytes) finishTooLarge()
        return
      }
      bytes += chunk.length
      if (bytes > config.maximumRequestBytes) {
        markTooLarge()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (oversized) {
        finishTooLarge()
        return
      }
      if (settled) return
      settled = true
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(Object.assign(new Error('Request body must contain valid JSON.'), { status: 400 }))
      }
    })
    request.on('error', (error) => {
      if (oversized) finishTooLarge()
      else if (!settled) {
        settled = true
        reject(error)
      }
    })
    if (oversized) {
      drainTimer = setTimeout(finishTooLarge, 10_000)
      request.resume()
    }
  })
}

function matchesSecret(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false
  const suppliedDigest = createHash('sha256').update(provided).digest()
  const expectedDigest = createHash('sha256').update(expected).digest()
  return timingSafeEqual(suppliedDigest, expectedDigest)
}

const hasApiKey = (request) =>
  matchesSecret(request.headers['x-api-key'], config.apiKey)

function errorResponse(error) {
  const status = Number.isInteger(error?.status) ? error.status : 500
  if (status === 500) logger.error('Mock carrier request failed:', error)
  return {
    status,
    body: {
      error: {
        code:
          status < 500 && typeof error?.code === 'string' && /^[A-Z_]+$/.test(error.code)
            ? error.code
            : status === 413
              ? 'REQUEST_TOO_LARGE'
              : status === 400
                ? 'INVALID_REQUEST'
                : status === 409
                  ? 'RATE_UNAVAILABLE'
                  : 'INTERNAL_ERROR',
        message:
          status === 500
            ? 'An unexpected carrier error occurred.'
            : error.message,
        ...(error?.details ? { details: error.details } : {}),
      },
    },
  }
}

async function handleFaultAdmin(request, response, url) {
  if (!matchesSecret(request.headers['x-admin-key'], config.faultAdminKey)) {
    send(response, 401, {
      error: {
        code: 'UNAUTHORIZED',
        message: 'A valid fault admin key is required.',
      },
    })
    return
  }
  try {
    if (url.pathname === '/admin/faults') {
      if (request.method === 'GET') {
        send(response, 200, { rules: faults.list(), limits: faultLimits })
        return
      }
      if (request.method === 'POST') {
        const rule = faults.add(await parseJson(request))
        logger.warn(`Fault rule ${rule.id} added: ${rule.mode} on ${rule.endpoint}.`)
        send(response, 201, rule)
        return
      }
      if (request.method === 'DELETE') {
        const cleared = faults.clear()
        logger.warn(`All fault rules cleared (${cleared}).`)
        send(response, 200, { cleared })
        return
      }
    } else if (request.method === 'DELETE') {
      const id = url.pathname.slice('/admin/faults/'.length)
      if (faults.remove(id)) {
        logger.warn(`Fault rule ${id.slice(0, 36)} removed.`)
        send(response, 200, { deleted: true })
      } else {
        send(response, 404, {
          error: { code: 'NOT_FOUND', message: 'Fault rule not found.' },
        })
      }
      return
    }
    send(response, 405, {
      error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed.' },
    })
  } catch (error) {
    const result = errorResponse(error)
    send(response, result.status, result.body)
  }
}

const server = createServer(async (request, response) => {
  let url
  try {
    // A fixed base: the Host header and request target are client-controlled
    // and must never be able to make URL parsing throw.
    url = new URL(request.url, 'http://localhost')
  } catch {
    send(response, 400, {
      error: { code: 'INVALID_REQUEST', message: 'Request URL is invalid.' },
    })
    return
  }
  if (request.method === 'GET' && url.pathname === '/metrics') {
    if (process.env.METRICS_LOOPBACK_ONLY === 'true' && !loopbackAddresses.has(request.socket.remoteAddress)) {
      return send(response, 404, { error: { code: 'NOT_FOUND' } })
    }
    response.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' })
    response.end(renderMetrics('carrier-mock', true))
    return
  }
  if (request.method === 'GET' && ['/health', '/health/live'].includes(url.pathname)) {
    send(response, 200, { status: 'ok' })
    return
  }
  // When fault simulation is off these paths are not special-cased at all, so
  // they fall through to the normal API-key check and a plain 404.
  if (
    config.faultsEnabled &&
    (url.pathname === '/admin/faults' || url.pathname.startsWith('/admin/faults/'))
  ) {
    await handleFaultAdmin(request, response, url)
    return
  }
  if (!hasApiKey(request)) {
    send(response, 401, {
      error: {
        code: 'UNAUTHORIZED',
        message: 'A valid carrier API key is required.',
      },
    })
    return
  }

  // Returns true when a simulated failure has already answered the request.
  async function injectFault(endpoint, carrierCode) {
    if (!config.faultsEnabled) return false
    const rule = faults.match({ endpoint, carrierCode })
    if (!rule) return false
    logger.warn(
      `Simulating ${rule.mode} on ${endpoint}${carrierCode ? ` for ${carrierCode}` : ''} (rule ${rule.id}).`,
    )
    return faults.apply(rule, request, response, send)
  }

  try {
    // Only POST routes take a body; anything else falls through to the 404.
    const input = request.method === 'POST' ? await parseJson(request) : undefined
    if (request.method === 'POST' && url.pathname === '/rates') {
      if (await injectFault('rates')) return
      const available = []
      const unavailableCarriers = []
      if (input?.carrierCode !== undefined && !carrierProfiles.some((carrier) => carrier.code === input.carrierCode)) {
        send(response, 400, { error: { code: 'INVALID_CARRIER', message: 'Carrier code is invalid.' } })
        return
      }
      if (input?.availabilityOnly === true && input.carrierCode) {
        // Configured services have their own weight and route limits. Probe transport availability only.
        validateShipment(input)
        const rule = config.faultsEnabled ? faults.match({ endpoint: 'rates', carrierCode: input.carrierCode }) : undefined
        if (rule?.mode === 'slow') await faults.delay(rule.delayMs, response)
        if (!response.destroyed) send(response, 200, { available: !rule || rule.mode === 'slow' })
        return
      }
      const requestedRates = calculateRates(input).filter(
        (rate) => input?.carrierCode === undefined || input.carrierCode === rate.carrierCode,
      )
      for (const rate of requestedRates) {
        // Carrier-specific rules model a partial outage: that carrier simply
        // does not return a quote (or is slow), the others still answer.
        const rule = config.faultsEnabled
          ? faults.match({ endpoint: 'rates', carrierCode: rate.carrierCode })
          : undefined
        if (!rule) {
          available.push(rate)
        } else if (rule.mode === 'slow') {
          await faults.delay(rule.delayMs, response)
          available.push(rate)
        } else {
          unavailableCarriers.push({ carrierCode: rate.carrierCode, reason: rule.mode })
        }
      }
      if (response.destroyed) return
      send(response, 200, {
        rates: available,
        ...(unavailableCarriers.length ? { unavailableCarriers } : {}),
      })
      return
    }
    if (request.method === 'POST' && url.pathname === '/labels') {
      if (await injectFault('labels')) return
      const label = createMockLabel(input)
      if (await injectFault('labels', label.carrierCode)) return
      send(response, 201, label)
      return
    }
    if (request.method === 'POST' && url.pathname === '/events') {
      if (await injectFault('events')) return
      if (
        !carrierProfiles.some((carrier) => carrier.code === input?.carrierCode) ||
        typeof input?.trackingNumber !== 'string' ||
        !input.trackingNumber.trim() ||
        input.trackingNumber.length > 80 ||
        !eventTypes.includes(input?.eventType) ||
        (input.occurredAt !== undefined &&
          (typeof input.occurredAt !== 'string' ||
            input.occurredAt.length > 64 ||
            Number.isNaN(Date.parse(input.occurredAt))))
      ) {
        send(response, 400, {
          error: {
            code: 'INVALID_EVENT',
            message: 'carrierCode, trackingNumber, eventType, or occurredAt is invalid.',
          },
        })
        return
      }
      if (await injectFault('events', input.carrierCode)) return
      const event = {
        eventId: randomUUID(),
        carrierCode: input.carrierCode,
        trackingNumber: input.trackingNumber,
        eventType: input.eventType,
        occurredAt: new Date(input.occurredAt ?? Date.now()).toISOString(),
        ...(typeof input.message === 'string'
          ? { message: input.message.slice(0, 240) }
          : {}),
      }
      const incomingId = request.headers['x-correlation-id']
      const correlationId = typeof incomingId === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(incomingId)
        ? incomingId : randomUUID()
      void startSpan('carrier.webhook', async (span) => {
        const result = await deliverWebhook(event, {
          baseUrl: config.webhookUrl,
          secret: config.webhookSecret,
          correlationId,
          traceHeaders: injectTrace({}),
        })
        const fields = { service: 'carrier-mock', correlationId, eventId: event.eventId, attempts: result.attempts, ...currentTraceFields() }
        if (!result.delivered) {
          span.setStatus({ code: 2 })
          recordOperationFailure()
          logger.error(JSON.stringify({ ...fields, outcome: 'webhook_delivery_failed', ...result }))
        } else {
          logger.info(JSON.stringify({ ...fields, outcome: 'webhook_delivered' }))
          if (event.eventType === 'DELIVERED') {
            recordVerifiedDelivery(correlationId, fields, (entry) => logger.info(JSON.stringify(entry)))
          }
        }
      }, { correlationId }, SpanKind.SERVER).catch((error) => {
        recordOperationFailure()
        logger.error('Carrier webhook failed:', error)
      })
      send(response, 202, { accepted: true, eventId: event.eventId })
      return
    }
    send(response, 404, {
      error: { code: 'NOT_FOUND', message: 'Carrier endpoint not found.' },
    })
  } catch (error) {
    const result = errorResponse(error)
    send(response, result.status, result.body)
  }
})

// Slow-client protection: never wait long for headers or a full request body.
// (These apply to receiving the request only, not to simulated slow responses.)
server.headersTimeout = 10_000
server.requestTimeout = 30_000

server.listen(config.port, config.host, () => {
  logger.info(
    `Mock carrier service listening at http://${config.host}:${config.port}.`,
  )
  if (config.faultsEnabled) {
    logger.warn(
      'Fault simulation is ENABLED: failures can be injected via /admin/faults. Never enable this in a shared or production environment.',
    )
  }
})

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => server.close(() => void stopTracing()))
}
