import { timingSafeEqual } from 'node:crypto'
import express from 'express'
import { loopbackAddresses, renderMetrics, recordHttpError, recordHttpRequest } from '../observability/metrics.js'
import { httpTracingMiddleware } from '../observability/tracing.js'

export function createTrackingHttpApp({ database, documentStore, internalSecret, signedUrlSeconds = 300, checkQueue, checkStorage }) {
  const app = express()
  app.disable('x-powered-by')
  app.use(httpTracingMiddleware('tracking-service'))
  app.use((request, response, next) => {
    response.once('finish', () => {
      if (response.statusCode >= 400) recordHttpError('tracking-service', request.method, response.statusCode)
      recordHttpRequest('tracking-service', request.method, response.statusCode)
    })
    next()
  })
  app.get('/health/live', (_request, response) => response.json({ status: 'ok', service: 'tracking-service', check: 'liveness' }))
  async function checkReadiness() {
    const dependencies = { postgres: 'unhealthy', sqs: checkQueue ? 'unhealthy' : 'unknown', s3: checkStorage ? 'unhealthy' : 'unknown' }
    try {
      await database.pool.query('SELECT 1')
      dependencies.postgres = 'ok'
      await checkQueue?.()
      if (checkQueue) dependencies.sqs = 'ok'
      await checkStorage?.()
      if (checkStorage) dependencies.s3 = 'ok'
      return { ready: true, dependencies }
    } catch {
      return { ready: false, dependencies }
    }
  }
  app.get('/health/ready', async (_request, response) => {
    const { ready, dependencies } = await checkReadiness()
    response.status(ready ? 200 : 503).json({ status: ready ? 'ok' : 'unhealthy', service: 'tracking-service', check: 'readiness', dependencies })
  })
  app.get('/health', async (_request, response) => {
    try { await database.pool.query('SELECT 1'); response.json({ status: 'ok', service: 'tracking-service', check: 'readiness' }) }
    catch { response.status(503).json({ status: 'unhealthy', service: 'tracking-service', check: 'readiness' }) }
  })
  app.get('/metrics', async (request, response) => {
    if (process.env.METRICS_LOOPBACK_ONLY === 'true' && !loopbackAddresses.has(request.socket.remoteAddress)) {
      return response.sendStatus(404)
    }
    const readiness = process.env.METRICS_LOOPBACK_ONLY === 'true' ? await checkReadiness() : undefined
    return response.type('text/plain; version=0.0.4; charset=utf-8').send(renderMetrics('tracking-service', readiness?.ready))
  })
  app.get('/internal/documents/:orderId/:type', async (request, response) => {
    response.set('Cache-Control', 'private, no-store')
    const supplied = Buffer.from(request.get('X-ShipHub-Internal-Event') ?? '')
    const expected = Buffer.from(internalSecret)
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return response.status(401).json({ error: { code: 'UNAUTHORIZED' } })
    }
    const { orderId, type } = request.params
    if (!['label', 'manifest'].includes(type)) return response.status(400).json({ error: { code: 'INVALID_DOCUMENT_TYPE' } })
    const { shipmentId, sellerId } = request.query
    const scoped = shipmentId !== undefined || sellerId !== undefined
    if (scoped && ![shipmentId, sellerId].every((value) => typeof value === 'string' && value.length > 0 && value.length <= 200)) {
      return response.status(400).json({ error: { code: 'INVALID_DOCUMENT_SCOPE' } })
    }
    try {
      // Label Print Step 04 -> After internal authentication, look up the document in PostgreSQL and sign its S3 object URL.
      const document = await database.findDocument(orderId, type, scoped ? { shipmentId, sellerId } : undefined)
      if (!document || !await documentStore.exists(document.object_key)) {
        return response.status(404).json({ error: { code: 'DOCUMENT_NOT_FOUND' } })
      }
      return response.json({ url: await documentStore.signedUrl(document.object_key), expiresIn: signedUrlSeconds })
    } catch {
      return response.status(503).json({ error: { code: 'DOCUMENT_UNAVAILABLE' } })
    }
  })
  app.use((_request, response) => response.status(404).json({ error: { code: 'NOT_FOUND' } }))
  return app
}
