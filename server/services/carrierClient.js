import { HttpError } from '../errors.js'

export function createCarrierClient({
  baseUrl,
  apiKey,
  timeoutMs = 3000,
  fetchImpl = fetch,
} = {}) {
  async function post(path, payload) {
    if (!baseUrl || !apiKey) {
      throw new HttpError(
        503,
        'CARRIER_NOT_CONFIGURED',
        'Carrier rate service is not configured.',
      )
    }

    let response
    try {
      response = await fetchImpl(new URL(path, baseUrl), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': apiKey,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw new HttpError(
        503,
        'CARRIER_UNAVAILABLE',
        error?.name === 'TimeoutError'
          ? 'Carrier service timed out. Please try again.'
          : 'Carrier service is currently unavailable.',
      )
    }

    let body
    try {
      body = await response.json()
    } catch {
      throw new HttpError(
        502,
        'INVALID_CARRIER_RESPONSE',
        'Carrier service returned an invalid response.',
      )
    }
    if (!response.ok) {
      if (response.status === 400 || response.status === 409) {
        throw new HttpError(
          response.status,
          body?.error?.code ?? 'CARRIER_REQUEST_REJECTED',
          body?.error?.message ?? 'Carrier service rejected the request.',
          body?.error?.details,
        )
      }
      throw new HttpError(
        503,
        'CARRIER_UNAVAILABLE',
        'Carrier service is currently unavailable.',
      )
    }
    return body
  }

  return {
    async checkCarrierAvailability(shipment, carrierCode) {
      const result = await post('/rates', { ...shipment, carrierCode, availabilityOnly: true })
      if (result?.available !== true) {
        throw new HttpError(503, 'CARRIER_UNAVAILABLE', 'The carrier is temporarily unavailable.')
      }
    },
    getRates: async (shipment) => {
      const result = await post('/rates', shipment)
      if (!Array.isArray(result?.rates)) {
        throw new HttpError(
          502,
          'INVALID_CARRIER_RESPONSE',
          'Carrier service returned an invalid rate list.',
        )
      }
      return result.rates
    },
    async getRateForCarrier(shipment, carrierCode) {
      // Rate Comparison Step 06A -> Send the carrier-specific quote request to the configured carrier API.
      const result = await post('/rates', { ...shipment, carrierCode })
      if (!Array.isArray(result?.rates) || !Array.isArray(result?.unavailableCarriers ?? [])) {
        throw new HttpError(502, 'INVALID_CARRIER_RESPONSE', 'Carrier service returned an invalid rate list.')
      }
      if ((result.unavailableCarriers ?? []).some((item) => item.carrierCode === carrierCode)) {
        throw new HttpError(503, 'CARRIER_UNAVAILABLE', `Carrier ${carrierCode} is currently unavailable.`)
      }
      return result.rates.find((rate) => rate.carrierCode === carrierCode) ?? null
    },
    async createLabel(shipment) {
      // Label Generation Step 05.1 -> Request the carrier label before saving its tracking number locally.
      const result = await post('/labels', shipment)
      if (
        typeof result?.trackingNumber !== 'string' ||
        typeof result?.labelReference !== 'string' ||
        typeof result?.carrierCode !== 'string'
      ) {
        throw new HttpError(
          502,
          'INVALID_CARRIER_RESPONSE',
          'Carrier service returned an invalid label response.',
        )
      }
      return result
    },
  }
}
