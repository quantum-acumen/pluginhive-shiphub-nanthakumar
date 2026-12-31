import { recordLabelCreated } from '../../observability/metrics.js'
import { asyncHandler } from './asyncHandler.js'
import { randomUUID } from 'node:crypto'
import { HttpError } from '../errors.js'
import { toManifestDocument } from '../utils/commons.js'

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
      response.set('Cache-Control', 'private, no-store').json({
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
      response.set('Cache-Control', 'private, no-store')
      const { id, type } = request.params
      if (!['label', 'manifest'].includes(type)) {
        throw new HttpError(400, 'INVALID_DOCUMENT_TYPE', 'Select a label or manifest.')
      }
      const shipment = await shipmentService.getShipment(id, request.auth.sellerId, { includeDocumentId: true })
      if (!shipment || (type === 'manifest' && !shipment.manifestReference)) {
        throw new HttpError(404, 'DOCUMENT_NOT_FOUND', 'Shipment document was not found.')
      }
      // Label Print Step 03 -> Check order access before serving a local manifest preview or requesting a stored label.
      const preview = request.query.format === 'preview'
      if (preview && type === 'manifest') {
        return response.json(toManifestDocument(shipment))
      }
      if (!trackingClient) {
        response.status(503).json({ error: { code: 'TRACKING_SERVICE_UNAVAILABLE', message: 'Shipment documents are temporarily unavailable.' } })
        return
      }
      const scope = { shipmentId: shipment.documentShipmentId, sellerId: shipment.sellerId }
      if (preview) return response.json(await trackingClient.getDocument(shipment.orderId, type, scope))
      response.json(await trackingClient.getDocumentUrl(shipment.orderId, type, scope))
    }),
    createLabel: asyncHandler(async (request, response) => {
      const result = await shipmentService.createLabel(
        request.params.id,
        request.auth.sellerId,
        correlationId(request),
      )
      if (!result.replayed) recordLabelCreated()
      response.status(result.replayed ? 200 : 201).json(result.shipment)
    }),
    createManifest: asyncHandler(async (request, response) => {
      // Manifest Step 02A -> Use the authenticated seller scope and propagate the correlation ID to the document event.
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
