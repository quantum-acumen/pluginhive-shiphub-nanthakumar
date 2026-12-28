import { createHash } from 'node:crypto'
import { emailPattern } from '../utils/regex.js'

const windowMs = 15 * 60 * 1000

// Check both buckets before charging either. Repeated requests for a blocked account
// cannot drain the shared IP budget, and concurrent requests see one decision.
const takeRedisAttempt = `
local window = tonumber(ARGV[#KEYS + 1])
local blocked = 0
local blockedTtl = 0
for i, key in ipairs(KEYS) do
  local count = tonumber(redis.call('GET', key) or '0')
  if count >= tonumber(ARGV[i]) then
    local ttl = redis.call('PTTL', key)
    if ttl > blockedTtl then
      blocked = i
      blockedTtl = ttl
    end
  end
end
if blocked > 0 then return {0, tonumber(ARGV[blocked]), 0, blockedTtl} end

local limit = tonumber(ARGV[1])
local remaining = limit
local ttl = window
for i, key in ipairs(KEYS) do
  local count = redis.call('INCR', key)
  if count == 1 then redis.call('PEXPIRE', key, window) end
  local bucketLimit = tonumber(ARGV[i])
  if bucketLimit - count <= remaining then
    limit = bucketLimit
    remaining = bucketLimit - count
    ttl = redis.call('PTTL', key)
  end
end
return {1, limit, remaining, ttl}
`

function emailIdentity(request) {
  const email = typeof request.body?.email === 'string' ? request.body.email.trim().toLowerCase() : ''
  return email.length <= 254 && emailPattern.test(email) ? email : undefined
}

function passwordChangeIdentity(request) {
  return /^Bearer\s+([^\s]+)$/i.exec(request.get('Authorization') ?? '')?.[1]
}

function memoryAttempts() {
  const buckets = new Map()
  let nextCleanup = 0
  return (keys, limits) => {
    const now = Date.now()
    if (now >= nextCleanup) {
      for (const [key, bucket] of buckets) {
        if (bucket.resetAt <= now) buckets.delete(key)
      }
      nextCleanup = now + windowMs
    }
    const attempts = keys.map((key, index) => {
      const previous = buckets.get(key)
      const bucket = previous?.resetAt > now ? previous : { count: 0, resetAt: now + windowMs }
      return { key, bucket, limit: limits[index] }
    })
    const blocked = attempts.reduce((latest, attempt) =>
      attempt.bucket.count >= attempt.limit && (!latest || attempt.bucket.resetAt > latest.bucket.resetAt)
        ? attempt : latest, null)
    if (blocked) return [0, blocked.limit, 0, blocked.bucket.resetAt - now]

    let tightest = attempts[0]
    for (const attempt of attempts) {
      attempt.bucket.count += 1
      buckets.set(attempt.key, attempt.bucket)
      if (attempt.limit - attempt.bucket.count <= tightest.limit - tightest.bucket.count) tightest = attempt
    }
    return [1, tightest.limit, tightest.limit - tightest.bucket.count, tightest.bucket.resetAt - now]
  }
}

function createAuthLimiter(redis, action, ipLimit, identityLimit, identify) {
  const takeLocalAttempt = memoryAttempts()
  const key = (type, value) => `{shiphub:auth:${action}}:${type}:${createHash('sha256').update(value).digest('hex')}`

  return async (request, response, next) => {
    const ip = request.ip ?? request.socket.remoteAddress ?? 'unknown'
    const identity = identify(request)
    const keys = [key('ip', ip)]
    const limits = [ipLimit]
    if (identity) {
      keys.push(key('identity', identity))
      limits.push(identityLimit)
    }
    let result
    if (redis?.isReady) {
      try {
        result = await redis.withCommandOptions({ abortSignal: AbortSignal.timeout(500) })
          .eval(takeRedisAttempt, { keys, arguments: [...limits.map(String), String(windowMs)] })
      } catch {
        // Keep the endpoint rate-limited during a Redis outage.
      }
    }
    const [allowed, limit, remaining, ttl] = result ?? takeLocalAttempt(keys, limits)
    const retryAfter = String(Math.max(1, Math.ceil(ttl / 1000)))
    response.set({ 'RateLimit-Limit': String(limit), 'RateLimit-Remaining': String(remaining), 'RateLimit-Reset': retryAfter })
    if (allowed) return next()
    response.set('Retry-After', retryAfter).status(429).json({
      error: { code: 'RATE_LIMITED', message: 'Too many requests. Please try again later.' },
    })
  }
}

export function createAuthRateLimiters(redis) {
  return {
    login: createAuthLimiter(redis, 'login', 100, 10, emailIdentity),
    register: createAuthLimiter(redis, 'register', 20, 5, emailIdentity),
    changePassword: createAuthLimiter(redis, 'password-change', 50, 10, passwordChangeIdentity),
  }
}
