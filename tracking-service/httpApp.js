import { timingSafeEqual } from 'node:crypto'
import express from 'express'

export function createTrackingHttpApp({ database, documentStore, internalSecret, signedUrlSeconds = 300 }) {
  const app = express()
  app.disable('x-powered-by')
  app.get('/health', async (_request, response) => {
    try {
      await database.pool.query('SELECT 1')
      response.json({ status: 'ok', service: 'tracking-service' })
    } catch {
      response.status(503).json({ status: 'unhealthy', service: 'tracking-service' })
    }
  })
  app.get('/internal/documents/:orderId/:type', async (request, response) => {
    const supplied = Buffer.from(request.get('X-ShipHub-Internal-Event') ?? '')
    const expected = Buffer.from(internalSecret)
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return response.status(401).json({ error: { code: 'UNAUTHORIZED' } })
    }
    const { orderId, type } = request.params
    if (!['label', 'manifest'].includes(type)) return response.status(400).json({ error: { code: 'INVALID_DOCUMENT_TYPE' } })
    try {
      const document = await database.findDocument(orderId, type)
      if (!document) return response.status(404).json({ error: { code: 'DOCUMENT_NOT_FOUND' } })
      return response.json({ url: await documentStore.signedUrl(document.object_key), expiresIn: signedUrlSeconds })
    } catch {
      return response.status(503).json({ error: { code: 'DOCUMENT_UNAVAILABLE' } })
    }
  })
  app.use((_request, response) => response.status(404).json({ error: { code: 'NOT_FOUND' } }))
  return app
}
