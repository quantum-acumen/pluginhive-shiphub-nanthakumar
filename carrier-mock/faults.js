import { randomUUID } from 'node:crypto'
import { carrierProfiles } from './rates.js'

// Failure simulation for the mock carrier API.
//
// A "fault rule" tells the mock to misbehave for matching requests. Rules live
// in memory only, expire automatically, and are managed through the admin
// endpoints in server.js (which only exist when CARRIER_FAULTS_ENABLED=true).

export const faultModes = [
  'error', // respond with a 500, 502 or 504
  'unavailable', // respond 503 with Retry-After
  'rate_limited', // respond 429 with Retry-After
  'timeout', // never answer: hold the connection, then drop it
  'slow', // answer normally, but only after a delay
  'connection_reset', // drop the connection immediately, no response
  'malformed_response', // 200 with a truncated JSON body
]
export const faultEndpoints = ['*', 'rates', 'labels', 'events']

export const faultLimits = Object.freeze({
  maxRules: 20,
  maxSlowDelayMs: 30_000,
  defaultTimeoutHoldMs: 30_000,
  maxTimeoutHoldMs: 60_000,
  defaultRetryAfterSeconds: 30,
  maxRetryAfterSeconds: 3600,
  maxTimes: 10_000,
  defaultTtlSeconds: 3600,
  maxTtlSeconds: 86_400,
  maxConcurrentHolds: 100,
})

const allowedFields = new Set([
  'endpoint',
  'carrierCode',
  'mode',
  'status',
  'delayMs',
  'retryAfterSeconds',
  'probability',
  'times',
  'ttlSeconds',
])
const errorStatuses = [500, 502, 504]

function invalid(details) {
  const error = new Error('Fault rule is invalid.')
  error.status = 400
  error.code = 'INVALID_FAULT_RULE'
  error.details = details
  return error
}

function isIntegerInRange(value, minimum, maximum) {
  return Number.isInteger(value) && value >= minimum && value <= maximum
}

export function normalizeRule(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid(['Body must be a JSON object.'])
  }
  const errors = []
  for (const field of Object.keys(input)) {
    if (!allowedFields.has(field)) errors.push(`${field} is not a supported field.`)
  }

  const endpoint = input.endpoint ?? '*'
  if (!faultEndpoints.includes(endpoint)) {
    errors.push(`endpoint must be one of: ${faultEndpoints.join(', ')}.`)
  }
  if (
    input.carrierCode !== undefined &&
    !carrierProfiles.some((carrier) => carrier.code === input.carrierCode)
  ) {
    errors.push(
      `carrierCode must be one of: ${carrierProfiles.map((c) => c.code).join(', ')}.`,
    )
  }
  if (!faultModes.includes(input.mode)) {
    errors.push(`mode must be one of: ${faultModes.join(', ')}.`)
  }

  const rule = { endpoint, mode: input.mode }
  if (input.carrierCode !== undefined) rule.carrierCode = input.carrierCode

  if (input.mode === 'error') {
    rule.status = input.status ?? 500
    if (!errorStatuses.includes(rule.status)) {
      errors.push(`status must be one of: ${errorStatuses.join(', ')}.`)
    }
  } else if (input.status !== undefined) {
    errors.push('status is only valid with mode "error".')
  }

  if (input.mode === 'slow' || input.mode === 'timeout') {
    const maximum =
      input.mode === 'slow' ? faultLimits.maxSlowDelayMs : faultLimits.maxTimeoutHoldMs
    rule.delayMs =
      input.delayMs ??
      (input.mode === 'slow' ? 1000 : faultLimits.defaultTimeoutHoldMs)
    if (!isIntegerInRange(rule.delayMs, 1, maximum)) {
      errors.push(`delayMs must be an integer between 1 and ${maximum}.`)
    }
  } else if (input.delayMs !== undefined) {
    errors.push('delayMs is only valid with mode "slow" or "timeout".')
  }

  if (input.mode === 'unavailable' || input.mode === 'rate_limited') {
    rule.retryAfterSeconds =
      input.retryAfterSeconds ?? faultLimits.defaultRetryAfterSeconds
    if (!isIntegerInRange(rule.retryAfterSeconds, 1, faultLimits.maxRetryAfterSeconds)) {
      errors.push(
        `retryAfterSeconds must be an integer between 1 and ${faultLimits.maxRetryAfterSeconds}.`,
      )
    }
  } else if (input.retryAfterSeconds !== undefined) {
    errors.push('retryAfterSeconds is only valid with mode "unavailable" or "rate_limited".')
  }

  rule.probability = input.probability ?? 1
  if (
    typeof rule.probability !== 'number' ||
    !Number.isFinite(rule.probability) ||
    rule.probability <= 0 ||
    rule.probability > 1
  ) {
    errors.push('probability must be a number greater than 0 and at most 1.')
  }
  if (input.times !== undefined) {
    if (!isIntegerInRange(input.times, 1, faultLimits.maxTimes)) {
      errors.push(`times must be an integer between 1 and ${faultLimits.maxTimes}.`)
    }
    rule.times = input.times
  }
  rule.ttlSeconds = input.ttlSeconds ?? faultLimits.defaultTtlSeconds
  if (!isIntegerInRange(rule.ttlSeconds, 1, faultLimits.maxTtlSeconds)) {
    errors.push(`ttlSeconds must be an integer between 1 and ${faultLimits.maxTtlSeconds}.`)
  }

  if (errors.length) throw invalid(errors)
  return rule
}

function waitFor(milliseconds, response) {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      response.off('close', finish)
      resolve()
    }
    const timer = setTimeout(finish, milliseconds)
    response.once('close', finish) // stop waiting if the client gives up
  })
}

export function createFaultRegistry({
  now = Date.now,
  random = Math.random,
  maxRules = faultLimits.maxRules,
  maxConcurrentHolds = faultLimits.maxConcurrentHolds,
} = {}) {
  const rules = new Map()
  let activeHolds = 0

  function purgeExpired() {
    for (const [id, rule] of rules) {
      if (rule.expiresAt <= now()) rules.delete(id)
    }
  }

  function publicView(rule) {
    const { remaining, expiresAt, triggered, createdAt, ...settings } = rule
    return {
      ...settings,
      ...(remaining !== undefined ? { remaining } : {}),
      triggered,
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
    }
  }

  return {
    list() {
      purgeExpired()
      return [...rules.values()].map(publicView)
    },

    add(input) {
      const normalized = normalizeRule(input)
      purgeExpired()
      if (rules.size >= maxRules) {
        const error = new Error(`At most ${maxRules} fault rules can be active at once.`)
        error.status = 409
        error.code = 'FAULT_LIMIT_REACHED'
        throw error
      }
      const { ttlSeconds, times, ...settings } = normalized
      const createdAt = now()
      const rule = {
        id: randomUUID(),
        ...settings,
        ...(times !== undefined ? { times, remaining: times } : {}),
        triggered: 0,
        createdAt,
        expiresAt: createdAt + ttlSeconds * 1000,
      }
      rules.set(rule.id, rule)
      return publicView(rule)
    },

    remove(id) {
      return rules.delete(id)
    },

    clear() {
      const count = rules.size
      rules.clear()
      return count
    },

    // Find the first active rule that applies to this request. Without a
    // carrierCode only carrier-independent rules are considered; with one, only
    // rules for that carrier are. A match consumes one of the rule's `times`.
    match({ endpoint, carrierCode }) {
      purgeExpired()
      for (const rule of rules.values()) {
        if (rule.endpoint !== '*' && rule.endpoint !== endpoint) continue
        if (rule.carrierCode !== carrierCode) continue
        if (rule.remaining === 0) continue
        if (rule.probability < 1 && random() >= rule.probability) continue
        if (rule.remaining !== undefined) rule.remaining -= 1
        rule.triggered += 1
        return publicView(rule)
      }
      return undefined
    },

    // Pause for `milliseconds`, or until the client disconnects.
    delay: waitFor,

    activeHolds: () => activeHolds,

    // Carry out a rule. Resolves true when the request has been fully handled
    // (so the caller must stop), false when the caller should carry on as normal
    // (only for "slow", after the delay).
    async apply(rule, request, response, send) {
      const marker = { 'X-Fault-Simulated': rule.id }
      switch (rule.mode) {
        case 'slow':
          await waitFor(rule.delayMs, response)
          return response.destroyed
        case 'error':
          send(
            response,
            rule.status,
            { error: { code: 'SIMULATED_CARRIER_ERROR', message: 'Simulated carrier failure.' } },
            marker,
          )
          return true
        case 'unavailable':
          send(
            response,
            503,
            { error: { code: 'CARRIER_UNAVAILABLE', message: 'Simulated carrier service outage.' } },
            { ...marker, 'Retry-After': String(rule.retryAfterSeconds) },
          )
          return true
        case 'rate_limited':
          send(
            response,
            429,
            { error: { code: 'RATE_LIMITED', message: 'Simulated carrier rate limit.' } },
            { ...marker, 'Retry-After': String(rule.retryAfterSeconds) },
          )
          return true
        case 'malformed_response':
          response.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            ...marker,
          })
          response.end('{"rates":[{"rateId":"RATE-')
          return true
        case 'connection_reset': {
          const socket = request.socket
          if (typeof socket.resetAndDestroy === 'function') socket.resetAndDestroy()
          else socket.destroy()
          return true
        }
        case 'timeout': {
          // Holding sockets open costs resources, so the number of simultaneous
          // holds is capped; beyond the cap we fail fast instead.
          if (activeHolds >= maxConcurrentHolds) {
            send(
              response,
              503,
              {
                error: {
                  code: 'CARRIER_UNAVAILABLE',
                  message: 'Too many simulated timeouts are in progress.',
                },
              },
              marker,
            )
            return true
          }
          activeHolds += 1
          try {
            await waitFor(rule.delayMs, response)
          } finally {
            activeHolds -= 1
          }
          request.socket.destroy()
          return true
        }
        default:
          return false
      }
    },
  }
}
