import { HttpError } from '../errors.js'

export function createTrackingClient({ baseUrl, internalSecret, fetchImpl = fetch }) {
  async function getDocumentUrl(orderId, type) {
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
  }

  return {
    getDocumentUrl,
    async getDocument(orderId, type) {
      const { url } = await getDocumentUrl(orderId, type)
      try {
        const documentUrl = new URL(url)
        if (!['http:', 'https:'].includes(documentUrl.protocol)) {
          throw new Error('Stored shipment document URL is invalid.')
        }
        // Label Print Step 05 -> Retrieve JSON from the presigned URL for the browser preview.
        const response = await fetchImpl(documentUrl, {
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        })
        if (!response.ok) throw new Error('Stored shipment document could not be read.')
        const document = await response.json()
        if (!document || typeof document !== 'object' || Array.isArray(document)) {
          throw new Error('Stored shipment document is not a JSON object.')
        }
        return document
      } catch {
        throw new HttpError(503, 'DOCUMENT_UNAVAILABLE', 'Shipment document is temporarily unavailable.')
      }
    },
  }
}
