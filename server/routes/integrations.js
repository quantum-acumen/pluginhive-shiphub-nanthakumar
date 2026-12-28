import { Router } from 'express'
import { externalOrder } from '../services/externalOrder.js'
import { HttpError, notFound } from '../errors.js'
import { requestHash } from '../utils/commons.js'
import { validateIdempotencyKey } from '../utils/validations.js'

export function createIntegrationRouter(keys, authenticate, webhooks) {
  const router = Router()
  router.use(authenticate, (request, response, next) => {
    if (request.auth.role !== 'seller' || !request.auth.sellerId) throw new HttpError(403, 'FORBIDDEN', 'Seller access is required.')
    response.set('Cache-Control', 'private, no-store')
    next()
  })
  router.get('/keys', async (req, res) => res.json(await keys.list(req.auth.sellerId)))
  router.post('/keys', async (req, res) => res.status(201).json(await keys.create(req.auth.sellerId, req.body ?? {})))
  router.post('/keys/:id/rotate', async (req, res) => res.json(await keys.rotate(req.auth.sellerId, req.params.id)))
  router.delete('/keys/:id', async (req, res) => {
    await keys.revoke(req.auth.sellerId, req.params.id)
    res.status(204).end()
  })
  if (webhooks) {
    router.get('/webhooks', async (req, res) => res.json(await webhooks.list(req.auth.sellerId)))
    router.post('/webhooks', async (req, res) => res.status(201).json(await webhooks.create(req.auth.sellerId, req.body ?? {})))
    router.delete('/webhooks/:id', async (req, res) => {
      await webhooks.revoke(req.auth.sellerId, req.params.id)
      res.status(204).end()
    })
    router.get('/webhooks/:id/deliveries', async (req, res) => res.json(await webhooks.history(req.auth.sellerId, req.params.id)))
  }
  return router
}

export function createPublicRouter({ keys, orderService, shipmentService, availability, bulkJobs, searchIndex }) {
  const router = Router()
  const authenticate = (scope) => async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    req.auth = await keys.authenticate(req.get('Authorization'), scope)
    next()
  }
  const read = authenticate('orders:read')
  const write = authenticate('orders:write')
  router.post('/orders', write, async (req, res) => {
    const { order, metadata } = externalOrder(req.body)
    const key = req.get('Idempotency-Key')
    validateIdempotencyKey(key)
    // Namespace integration idempotency by seller, independently of the permanent external order identity.
    const idempotency = 'integration.' + requestHash({ sellerId: req.auth.sellerId, key: key ?? metadata.integration })
    const result = await orderService.createOrder(order, idempotency, undefined, req.auth.sellerId, metadata)
    res.status(result.replayed ? 200 : 201).set('Idempotency-Replayed', String(result.replayed)).json(result.order)
  })
  router.post('/orders/bulk', write, async (req, res) => {
    if (!bulkJobs) throw new HttpError(503, 'BULK_UNAVAILABLE', 'Bulk orders are not configured.')
    res.status(202).json(await bulkJobs.create('import', req.auth, { ...req.body, dryRun: false },
      req.get('Idempotency-Key'), req.correlationId, true))
  })
  router.get('/orders/bulk/:jobId', read, async (req, res) => {
    if (!bulkJobs) throw notFound('Bulk job')
    res.json(await bulkJobs.get('import', req.params.jobId, req.auth))
  })
  router.get('/orders', read, async (req, res) =>
    res.json(await orderService.listOrders(req.query, undefined, req.auth.sellerId, { searchIndex })))
  router.get('/orders/:orderId', read, async (req, res) => res.json(await orderService.getOrder(req.params.orderId, undefined, req.auth.sellerId)))
  router.get('/orders/:orderId/tracking', read, async (req, res) => res.json(await shipmentService.getShipment(req.params.orderId, req.auth.sellerId)))
  router.post('/service-availability', authenticate('availability:read'), availability)
  router.use((_req, _res, next) => next(notFound('API endpoint')))
  return router
}

