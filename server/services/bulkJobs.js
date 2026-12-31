import { createHash, randomUUID } from 'node:crypto'
import mongoose from 'mongoose'
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { BulkJob } from '../models/BulkJob.js'
import { duplicateImportRow, HttpError, notFound } from '../errors.js'
import { requestHash } from '../utils/commons.js'
import { validateIdempotencyKey, validateOrderInput } from '../utils/validations.js'
import { externalOrder } from './externalOrder.js'
import { sellerProductSnapshot } from './productService.js'
import { injectTrace } from '../../observability/tracing.js'
import { observeBulkJob, recordBulkRow } from '../../observability/metrics.js'
import { orderRepository } from '../repositories/orderRepository.js'
import { logger } from '../logger.js'
import { parseBulkUpload, maxBulkRows } from './bulkUpload.js'
import { validateDimensions } from './shipmentDetails.js'

const completed = ['Completed', 'Completed with errors', 'Failed']
const eligibilityErrors = new Set(['LABEL_REQUEST_CONFLICT', 'ORDER_CHANGED_DURING_LABEL'])
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
export const bulkLeaseMs = 90_000

const duplicateUpload = () => new HttpError(409, 'DUPLICATE_BULK_UPLOAD',
  'This file has already been uploaded. Please upload a different file.')

function prepareCsvRows(entries) {
  const firstRows = new Map()
  const rows = entries.map((entry, index) => {
    if (entry.error) return entry
    try {
      const order = validateOrderInput(entry.input)
      // The catalog supplies these labels when a product ID is present.
      const importRowHash = requestHash(order.productId ? { ...order, productName: undefined, productCategory: undefined } : order)
      const firstRow = firstRows.get(importRowHash)
      if (firstRow !== undefined) {
        return { duplicateRow: duplicateImportRow(`This row duplicates row ${firstRow} in this file.`) }
      }
      firstRows.set(importRowHash, index + 1)
      return { ...entry, order, importRowHash }
    } catch (error) {
      if (!(error instanceof HttpError)) throw error
      return { validationError: error }
    }
  })
  return { rows, hashes: [...firstRows.keys()] }
}

function summarize(job) {
  const rows = job.rows.map(({ state, orderId, code, message }, index) => ({
    row: index + 1, state, orderId, code, message,
  }))
  const successful = rows.filter(({ state }) => ['valid', 'succeeded'].includes(state)).length
  const failed = rows.filter(({ state }) => ['invalid', 'failed'].includes(state)).length
  return {
    jobId: String(job._id), sellerId: job.sellerId, kind: job.kind, status: job.status, mode: job.mode,
    total: rows.length, processed: successful + failed, successful, failed, remaining: rows.length - successful - failed,
    rows, updatedAt: job.updatedAt, canConfirm: job.mode === 'validate' && completed.includes(job.status) && successful > 0,
    dispatchDelayed: job.dispatchDelayed === true,
  }
}

export function createBulkJobs({ bucket, region, orderService, shipmentService, rateService, referenceService, userService, notify,
  jobs = BulkJob, s3 = bucket ? new S3Client({ region, forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true' }) : null,
}) {
  async function sellerFor(auth, requested) {
    if (auth.role !== 'admin' && auth.role !== 'seller') {
      throw new HttpError(403, 'SELLER_REQUIRED', 'Choose an authorized seller for this job.')
    }
    const sellerId = auth.role === 'admin' ? requested : auth.sellerId
    if (!sellerId || typeof sellerId !== 'string' || (auth.role !== 'admin' && requested !== undefined)) {
      throw new HttpError(403, 'SELLER_REQUIRED', 'Choose an authorized seller for this job.')
    }
    await requireActiveSeller(sellerId)
    return sellerId
  }

  async function requireActiveSeller(sellerId) {
    const seller = await referenceService.getSeller(sellerId)
    const account = await userService.getSellerAccount(sellerId)
    if (!seller.isActive || !account?.isActive) throw new HttpError(409, 'SELLER_ACCOUNT_INACTIVE', 'The seller account is inactive.')
  }

  async function get(kind, id, auth) {
    if (!mongoose.isObjectIdOrHexString(id) || (auth.role !== 'admin' && (auth.role !== 'seller' || !auth.sellerId))) {
      throw notFound('Bulk job')
    }
    const job = await jobs.findOne({ _id: id, kind, ...(auth.role === 'admin' ? {} : { sellerId: auth.sellerId }) }).lean()
    if (!job) throw notFound('Bulk job')
    return job
  }

  async function create(kind, auth, input, key, correlationId, external = false) {
    if (!key) throw new HttpError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key with this request.')
    validateIdempotencyKey(key)
    const sellerId = await sellerFor(auth, input.sellerId)
    const identity = { sellerId, kind, key }
    let details
    let rows
    let labelDimensions
    let uploadHash
    if (kind === 'import') {
      const { format, content, dryRun = true } = input
      if (typeof dryRun !== 'boolean') throw new HttpError(400, 'INVALID_DRY_RUN', 'dryRun must be true or false.')
      if (external && format !== 'json') throw new HttpError(400, 'JSON_REQUIRED', 'External bulk orders require JSON.')
      rows = parseBulkUpload(format, content).map(() => ({ state: 'pending' }))
      details = { format, external, mode: dryRun ? 'validate' : 'execute', objectKey: `imports/${requestHash({ identity, content })}.${format}` }
      if (format === 'csv') uploadHash = createHash('sha256').update(content).digest('hex')
    } else {
      const { orderIds, policy = 'selected', dimensionsByOrder } = input
      if (!['selected', 'cheapest'].includes(policy)) throw new HttpError(400, 'INVALID_LABEL_POLICY', 'Choose a supported rate policy.')
      if (!Array.isArray(orderIds) || !orderIds.length || orderIds.length > maxBulkRows ||
        orderIds.some((id) => typeof id !== 'string' || !mongoose.isObjectIdOrHexString(id))) {
        throw new HttpError(400, 'INVALID_ORDER_IDS', `Select 1 to ${maxBulkRows} valid orders.`)
      }
      const ids = [...new Set(orderIds.map((id) => id.toLowerCase()))].sort()
      if (dimensionsByOrder !== undefined && (policy !== 'cheapest' || !dimensionsByOrder ||
        typeof dimensionsByOrder !== 'object' || Array.isArray(dimensionsByOrder) ||
        Object.keys(dimensionsByOrder).some((id) => !ids.includes(id)))) {
        throw new HttpError(400, 'INVALID_LABEL_DIMENSIONS', 'Supply package dimensions only for orders in this cheapest-rate job.')
      }
      const dimensions = Object.fromEntries(ids.filter((id) => dimensionsByOrder && Object.hasOwn(dimensionsByOrder, id))
        .map((id) => [id, validateDimensions(dimensionsByOrder[id])]))
      details = { mode: 'execute', orderIds: ids, policy }
      if (Object.keys(dimensions).length) labelDimensions = dimensions
      rows = ids.map((orderId) => ({ orderId, state: 'pending', dimensions: dimensions[orderId] }))
    }
    const fingerprint = requestHash(labelDimensions ? { ...details, dimensions: labelDimensions } : details)
    const replay = async () => {
      const existing = await jobs.findOne(identity).select('+fingerprint').lean()
      if (existing && existing.fingerprint !== fingerprint) {
        throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'This idempotency key was used for a different bulk request.')
      }
      return existing
    }
    const existing = await replay()
    if (existing) return summarize(existing)

    if (uploadHash) {
      if (await jobs.exists({ sellerId, uploadHash: { $eq: uploadHash, $type: 'string' } })) {
        const winner = await replay()
        if (winner) return summarize(winner)
        throw duplicateUpload()
      }
      // Keep the original request fingerprint for replays of jobs created by older releases.
      details.objectKey = `imports/${requestHash({ sellerId, uploadHash })}.csv`
    }
    // Publishable jobs always point to a stored file. Concurrent uploads of the same content share the object.
    if (details.objectKey) await s3.send(new PutObjectCommand({
      Bucket: bucket, Key: details.objectKey, Body: input.content, ContentType: 'application/octet-stream',
    }))
    try {
      return summarize(await jobs.create({
        ...identity, ...details, ...(uploadHash ? { uploadHash } : {}), fingerprint, rows,
        status: 'Queued', publishAfter: new Date(), correlationId, traceContext: injectTrace({}),
      }))
    } catch (error) {
      if (error.code !== 11000) throw error
      const winner = await replay()
      if (winner) return summarize(winner)
      if (uploadHash && error.keyPattern?.uploadHash) throw duplicateUpload()
      throw error
    }
  }

  async function restart(kind, id, auth, confirm = false) {
    const job = await get(kind, id, auth)
    await requireActiveSeller(job.sellerId)
    if (!completed.includes(job.status)) return summarize(job)
    if (confirm && job.mode !== 'validate') return summarize(job)
    const rows = job.rows.map((row) => (
      row.state === (confirm ? 'valid' : 'failed')
        ? { orderId: row.orderId, dimensions: row.dimensions, state: 'pending', attempts: 0 } : row
    ))
    if (!rows.some(({ state }) => state === 'pending')) return summarize(job)
    const saved = await jobs.findOneAndUpdate({ _id: job._id, generation: job.generation, status: job.status }, {
      $set: { rows, status: 'Queued', mode: confirm ? 'execute' : job.mode, publishAfter: new Date() },
      $inc: { generation: 1 },
      $unset: { leaseUntil: 1, leaseToken: 1, dispatchDelayed: 1 },
    }, { returnDocument: 'after' }).lean()
    return summarize(saved ?? await get(kind, id, auth))
  }

  async function process(kind, { jobId, generation }, extendVisibility, signal) {
    if (signal?.aborted) return false
    const leaseToken = randomUUID()
    const job = await jobs.findOneAndUpdate({
      _id: jobId, kind, generation, status: { $nin: completed },
      $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: new Date() } }],
    }, { $set: { leaseUntil: new Date(Date.now() + bulkLeaseMs), leaseToken } }, { returnDocument: 'after' }).lean()
    // An active delivery owns the work. The database outbox also recovers jobs whose delivery went to the DLQ.
    if (!job) return
    logger.info('Bulk job claimed', { kind, jobId, generation, correlationId: job.correlationId })
    const notifyProgress = () => notify?.({ jobId, sellerId: job.sellerId })
    const owned = { _id: job._id, generation, leaseToken }
    const update = async (change) => {
      const result = await jobs.updateOne(owned, change)
      if (!result.matchedCount) throw new Error('Bulk job lease was lost.')
    }
    const started = performance.now()
    let heartbeatError
    let heartbeatTask
    const heartbeat = setInterval(() => {
      if (heartbeatTask || heartbeatError) return
      heartbeatTask = Promise.all([
        update({ $set: { leaseUntil: new Date(Date.now() + bulkLeaseMs) } }),
        extendVisibility(),
      ]).catch((error) => { heartbeatError = error }).finally(() => { heartbeatTask = undefined })
    }, 20_000)
    try {
      await update({ $set: { status: job.mode === 'validate' ? 'Validating' : 'Processing' }, $unset: { dispatchDelayed: 1 } })
      let source
      let importedHashes
      if (job.objectKey) {
        try {
          const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: job.objectKey }))
          source = parseBulkUpload(job.format, await object.Body.transformToString())
        } catch (error) {
          if (error.name !== 'NoSuchKey' && ![400, 413].includes(error.status)) throw error
          const rows = job.rows.map((row) => row.state === 'pending'
            ? { ...row, state: 'invalid', code: 'UPLOAD_UNAVAILABLE', message: 'The import file is unavailable. Upload it again.' } : row)
          await update({ $set: { rows, status: 'Failed' }, $unset: { publishAfter: 1, uploadHash: 1 } })
          await notifyProgress()
          return
        }
        if (job.format === 'csv') {
          const csv = prepareCsvRows(source)
          source = csv.rows
          importedHashes = new Set(csv.hashes.length ? await orderRepository.findImportedRowHashes(csv.hashes, job.sellerId) : [])
        }
      }
      for (const [index, row] of job.rows.entries()) {
        if (row.state !== 'pending') continue
        while (row.state === 'pending') {
          if (signal?.aborted) return false
          if (heartbeatError) throw heartbeatError
          try {
            let orderId = row.orderId
            if (kind === 'import') {
              const entry = source[index]
              if (!entry || entry.error) throw new HttpError(400, 'INVALID_ROW', entry?.error ?? 'Order row is missing.')
              const key = `bulk.${jobId}.${index}`
              const previous = job.mode === 'execute' && await orderRepository.findByIdempotencyKey(key, job.sellerId)
              if (previous && previous.sellerId === job.sellerId) orderId = String(previous._id)
              else if (previous) throw new HttpError(409, 'ORDER_REASSIGNED', 'The previously imported order is assigned to another seller.')
              else {
                if (entry.validationError) throw entry.validationError
                if (entry.duplicateRow) throw entry.duplicateRow
                if (importedHashes?.has(entry.importRowHash)) throw duplicateImportRow()
                await requireActiveSeller(job.sellerId)
                const { order: input, metadata } = job.external ? externalOrder(entry.input) : { order: entry.input, metadata: { source: 'import' } }
                if (entry.importRowHash) metadata.importRowHash = entry.importRowHash
                const order = entry.order ?? validateOrderInput(input)
                Object.assign(order, await sellerProductSnapshot(order.productId, job.sellerId))
                if (order.dimensions) await rateService.requireAvailability(order, job.sellerId)
                if (job.mode === 'execute') {
                  const result = await orderService.createOrder(input, key, undefined, job.sellerId, metadata)
                  orderId = result.order.id
                }
              }
            } else {
              await requireActiveSeller(job.sellerId)
              if (job.policy === 'cheapest') {
                const order = await orderService.getOrder(row.orderId, undefined, job.sellerId)
                if (!order.selectedRate && !order.shippingLabelGenerated) {
                  const dimensions = order.dimensions ?? row.dimensions
                  if (!dimensions) throw new HttpError(409, 'PACKAGE_DIMENSIONS_REQUIRED',
                    'Enter package dimensions in a new bulk label job or select a rate on the order.')
                  const { rates } = await rateService.getRates(row.orderId, dimensions, job.sellerId)
                  if (!rates.length || new Set(rates.map(({ currency }) => currency)).size !== 1) {
                    throw new HttpError(409, 'RATE_SELECTION_REQUIRED', 'Choose a rate manually for this order.')
                  }
                  const { rateId } = rates.reduce((cheapest, rate) => rate.price < cheapest.price ? rate : cheapest)
                  await rateService.selectRate(row.orderId, { rateId, dimensions }, job.sellerId)
                }
              }
              await shipmentService.createLabel(row.orderId, job.sellerId, job.correlationId)
            }
            row.state = job.mode === 'validate' ? 'valid' : 'succeeded'
            row.orderId = orderId
          } catch (error) {
            row.attempts++
            const temporary = !(error instanceof HttpError) || error.status >= 500 || error.status === 429 || eligibilityErrors.has(error.code)
            row.state = temporary ? (row.attempts < 3 ? 'pending' : 'failed') : 'invalid'
            row.code = error instanceof HttpError ? error.code : 'ROW_PROCESSING_FAILED'
            row.message = error instanceof HttpError && error.status < 500
              ? (Array.isArray(error.details) ? error.details.join(' ') : error.message).slice(0, 400)
              : error?.code === 'LOCATION_LOOKUP_UNAVAILABLE'
                ? 'Postal verification is unavailable for this address. Check the location or retry this row.'
                : 'Processing failed temporarily. Retry this row from the job.'
          }
          if (row.state === 'valid' || row.state === 'succeeded') {
            delete row.code
            delete row.message
          }
          await update({ $set: { [`rows.${index}`]: row } })
          recordBulkRow(kind, row.state === 'pending' ? 'retry' : row.state)
          if (row.state !== 'pending' && index % 10 === 0) await notifyProgress()
          if (row.state === 'pending') await delay(500 * row.attempts)
        }
      }
      const failures = job.rows.filter(({ state }) => ['invalid', 'failed'].includes(state)).length
      const status = failures === job.rows.length ? 'Failed' : failures ? 'Completed with errors' : 'Completed'
      await update({ $set: { status }, $unset: { publishAfter: 1 } })
      observeBulkJob(kind, job.mode, (performance.now() - started) / 1000)
      await notifyProgress()
    } finally {
      clearInterval(heartbeat)
      await heartbeatTask
      await jobs.updateOne(owned, { $unset: { leaseUntil: 1, leaseToken: 1 } })
    }
  }
  return { create, get: async (...args) => summarize(await get(...args)), restart, process }
}
