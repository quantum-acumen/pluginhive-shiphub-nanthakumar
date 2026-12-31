export function createRateLimiter({ limit, windowMs, maxClients = 10_000 }) {
  const clients = new Map()
  let sweepAt = 0

  return (request, response, next) => {
    const now = Date.now()
    const key = request.ip ?? request.socket.remoteAddress ?? 'unknown'
    if (now >= sweepAt) {
      for (const [client, entry] of clients) {
        if (entry.resetAt <= now) clients.delete(client)
      }
      sweepAt = now + windowMs
    }
    let bucket = clients.get(key)
    if (!bucket || bucket.resetAt <= now) {
      const atCapacity = !bucket && clients.size >= maxClients
      bucket = atCapacity ? { count: limit, resetAt: sweepAt } : { count: 0, resetAt: now + windowMs }
      if (!atCapacity) clients.set(key, bucket)
    }

    response.setHeader('RateLimit-Limit', String(limit))
    response.setHeader(
      'RateLimit-Reset',
      String(Math.ceil((bucket.resetAt - now) / 1000)),
    )
    response.setHeader(
      'RateLimit-Remaining',
      String(Math.max(0, limit - bucket.count - 1)),
    )
    if (bucket.count >= limit) {
      response.setHeader(
        'Retry-After',
        String(Math.ceil((bucket.resetAt - now) / 1000)),
      )
      response.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests. Please try again later.',
        },
      })
      return
    }

    bucket.count += 1
    next()
  }
}
