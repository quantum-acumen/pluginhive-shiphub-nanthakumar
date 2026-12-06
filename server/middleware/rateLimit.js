export function createRateLimiter({ limit, windowMs }) {
  const clients = new Map()

  return (request, response, next) => {
    const now = Date.now()
    const key = request.ip ?? request.socket.remoteAddress ?? 'unknown'
    let bucket = clients.get(key)
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs }
      clients.set(key, bucket)
    }

    if (clients.size > 10_000) {
      for (const [client, entry] of clients) {
        if (entry.resetAt <= now) clients.delete(client)
      }
    }

    response.setHeader('RateLimit-Limit', String(limit))
    response.setHeader(
      'RateLimit-Reset',
      String(Math.ceil((bucket.resetAt - now) / 1000)),
    )
    response.setHeader(
      'RateLimit-Remaining',
      String(Math.max(0, limit - bucket.count)),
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
