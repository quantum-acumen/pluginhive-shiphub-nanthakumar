import { Router } from 'express'

export function createBulkJobRouter(jobs, kind) {
  const router = Router()
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'private, no-store')
    next()
  })
  router.post('/', async (request, response) => {
    response.status(202).json(await jobs.create(kind, request.auth, request.body ?? {},
      request.get('Idempotency-Key'), request.correlationId))
  })
  router.get('/:jobId', async (request, response) => {
    response.json(await jobs.get(kind, request.params.jobId, request.auth))
  })
  router.post('/:jobId/retry', async (request, response) => {
    response.status(202).json(await jobs.restart(kind, request.params.jobId, request.auth))
  })
  if (kind === 'import') {
    router.post('/:jobId/confirm', async (request, response) => {
      response.status(202).json(await jobs.restart(kind, request.params.jobId, request.auth, true))
    })
    router.get('/:jobId/errors', async (request, response) => {
      const job = await jobs.get(kind, request.params.jobId, request.auth)
      response.json({ rows: job.rows.filter(({ state }) => ['invalid', 'failed'].includes(state)) })
    })
  }
  return router
}
