import { createHmac } from 'node:crypto'

const requestTimeoutMs = 3000
const defaultDelay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds))

export async function deliverWebhook(event, {
  baseUrl,
  secret,
  correlationId,
  traceHeaders = {},
  fetchImpl = fetch,
  wait = defaultDelay,
  maximumAttempts = 5,
} = {}) {
  const body = JSON.stringify(event)
  const signature = createHmac('sha256', secret).update(body).digest('hex')
  const url = `${baseUrl.replace(/\/+$/, '')}/${encodeURIComponent(event.carrierCode)}`
  let lastError
  for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          ...traceHeaders,
          'Content-Type': 'application/json',
          'X-Carrier-Signature': signature,
          ...(correlationId ? { 'X-Correlation-ID': correlationId } : {}),
        },
        body,
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
      if (response.ok) return { delivered: true, attempts: attempt }
      if (response.status < 500) {
        return { delivered: false, attempts: attempt, status: response.status }
      }
      lastError = new Error(`Webhook endpoint returned ${response.status}.`)
    } catch (error) {
      lastError = error
    }
    if (attempt < maximumAttempts) await wait(200 * 2 ** (attempt - 1))
  }
  return {
    delivered: false,
    attempts: maximumAttempts,
    error: lastError instanceof Error ? lastError.message : 'Webhook delivery failed.',
  }
}
