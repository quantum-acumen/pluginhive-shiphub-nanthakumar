import { HttpError } from '../errors.js'

export function createTrackingClient({ baseUrl, internalSecret, fetchImpl = fetch }) {
  return {
    async getDocumentUrl(orderId, type) {
      if (!baseUrl || !internalSecret) {
        throw new HttpError(503, 'TRACKING_SERVICE_UNAVAILABLE', 'Shipment documents are temporarily unavailable.')
      }
      let response
      try {
        response = await fetchImpl(new URL(`/internal/documents/${encodeURIComponent(orderId)}/${type}`, baseUrl), {
          headers: { 'X-ShipHub-Internal-Event': internalSecret },
          signal: AbortSignal.timeout(3000),
        })
      } catch {
        throw new HttpError(503, 'TRACKING_SERVICE_UNAVAILABLE', 'Shipment documents are temporarily unavailable.')
      }
      if (response.status === 404) throw new HttpError(404, 'DOCUMENT_NOT_FOUND', 'Shipment document was not found.')
      if (!response.ok) throw new HttpError(503, 'TRACKING_SERVICE_UNAVAILABLE', 'Shipment documents are temporarily unavailable.')
      return response.json()
    },
  }
}
