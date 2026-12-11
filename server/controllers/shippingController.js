import { asyncHandler } from './asyncHandler.js'
import { randomUUID } from 'node:crypto'
import { HttpError } from '../errors.js'

function correlationId(request) {
  if (request.correlationId) return request.correlationId
  const incoming = request.get('X-Correlation-ID')
  return typeof incoming === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(incoming)
    ? incoming
    : randomUUID()
}

export function createShippingController(rateService, shipmentService, trackingClient) {
  return {
    getRates: asyncHandler(async (request, response) => {
      const result = await rateService.getRates(
        request.params.id,
        request.body?.dimensions,
        request.auth.sellerId,
      )
      response.json({
        data: Array.isArray(result) ? result : result.rates,
        ...(!Array.isArray(result) ? { unavailableCarriers: result.unavailableCarriers } : {}),
      })
    }),
    selectRate: asyncHandler(async (request, response) => {
      response.json(
        await rateService.selectRate(
          request.params.id,
          request.body,
          request.auth.sellerId,
        ),
      )
    }),
    getShipment: asyncHandler(async (request, response) => {
      response.json(
        await shipmentService.getShipment(
          request.params.id,
          request.auth.sellerId,
        ),
      )
    }),
    getDocumentUrl: asyncHandler(async (request, response) => {
      const { id, type } = request.params
      if (!['label', 'manifest'].includes(type)) {
        throw new HttpError(400, 'INVALID_DOCUMENT_TYPE', 'Document type must be label or manifest.')
      }
      await shipmentService.getShipment(id, request.auth.sellerId)
      if (!trackingClient) {
        response.status(503).json({ error: { code: 'TRACKING_SERVICE_UNAVAILABLE', message: 'Shipment documents are temporarily unavailable.' } })
        return
      }
      if (request.query.format === 'preview') {
        response.set('Cache-Control', 'private, no-store')
        return response.json(await trackingClient.getDocument(id, type))
      }
      response.json(await trackingClient.getDocumentUrl(id, type))
    }),
    createLabel: asyncHandler(async (request, response) => {
      const result = await shipmentService.createLabel(
        request.params.id,
        request.auth.sellerId,
        correlationId(request),
      )
      response.status(result.replayed ? 200 : 201).json(result.shipment)
    }),
    createManifest: asyncHandler(async (request, response) => {
      const result = await shipmentService.createManifest(
        request.params.id,
        request.auth.sellerId,
        correlationId(request),
      )
      response.status(result.replayed ? 200 : 201).json(result.shipment)
    }),
    markShipmentStatus: asyncHandler(async (request, response) => {
      response.json(
        await shipmentService.markStatus(
          request.params.id,
          request.body,
          request.auth.sellerId,
        ),
      )
    }),
  }
}
