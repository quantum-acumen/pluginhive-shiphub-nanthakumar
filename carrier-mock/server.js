import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { carrierProfiles, calculateRates, createMockLabel } from './rates.js'
import { deliverWebhook } from './webhooks.js'

const port = Number(process.env.PORT ?? 4010)
const apiKey = process.env.CARRIER_MOCK_API_KEY
const webhookSecret = process.env.CARRIER_WEBHOOK_SECRET
const webhookUrl =
  process.env.SHIPHUB_WEBHOOK_URL ??
  'http://api:4000/api/v1/webhooks/carriers'
const maximumRequestBytes = 16 * 1024
const eventTypes = [
  'PICKED_UP',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'EXCEPTION',
  'CANCELLED',
]

function send(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

function parseJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    request.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > maximumRequestBytes) {
        reject(Object.assign(new Error('Request body is too large.'), { status: 413 }))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(Object.assign(new Error('Request body must contain valid JSON.'), { status: 400 }))
      }
    })
    request.on('error', reject)
  })
}

function hasApiKey(request) {
  const provided = request.headers['x-api-key']
  if (!apiKey || typeof provided !== 'string') return false
  const suppliedDigest = createHash('sha256').update(provided).digest()
  const expectedDigest = createHash('sha256').update(apiKey).digest()
  return timingSafeEqual(suppliedDigest, expectedDigest)
}

function errorResponse(error) {
  const status = Number.isInteger(error?.status) ? error.status : 500
  if (status === 500) console.error('Mock carrier request failed:', error)
  return {
    status,
    body: {
      error: {
        code:
          status === 413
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

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host ?? 'localhost'}`)
  if (request.method === 'GET' && url.pathname === '/health') {
    send(response, 200, { status: 'ok' })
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

  try {
    const input = await parseJson(request)
    if (request.method === 'POST' && url.pathname === '/rates') {
      send(response, 200, { rates: calculateRates(input) })
      return
    }
    if (request.method === 'POST' && url.pathname === '/labels') {
      send(response, 201, createMockLabel(input))
      return
    }
    if (request.method === 'POST' && url.pathname === '/events') {
      if (!webhookSecret) {
        send(response, 503, {
          error: {
            code: 'WEBHOOK_NOT_CONFIGURED',
            message: 'Webhook delivery is not configured.',
          },
        })
        return
      }
      if (
        !carrierProfiles.some((carrier) => carrier.code === input?.carrierCode) ||
        typeof input?.trackingNumber !== 'string' ||
        !input.trackingNumber.trim() ||
        input.trackingNumber.length > 80 ||
        !eventTypes.includes(input?.eventType)
      ) {
        send(response, 400, {
          error: {
            code: 'INVALID_EVENT',
            message: 'carrierCode, trackingNumber, or eventType is invalid.',
          },
        })
        return
      }
      const event = {
        eventId: randomUUID(),
        carrierCode: input.carrierCode,
        trackingNumber: input.trackingNumber,
        eventType: input.eventType,
        occurredAt: input.occurredAt ?? new Date().toISOString(),
        ...(typeof input.message === 'string'
          ? { message: input.message.slice(0, 240) }
          : {}),
      }
      void deliverWebhook(event, {
        baseUrl: webhookUrl,
        secret: webhookSecret,
      }).then((result) => {
        if (!result.delivered) {
          console.error('Carrier webhook delivery failed:', result)
        } else {
          console.info(`Carrier webhook delivered after ${result.attempts} attempt(s).`)
        }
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

server.listen(port, '0.0.0.0', () => {
  console.info(`Mock carrier service listening on port ${port}`)
})
