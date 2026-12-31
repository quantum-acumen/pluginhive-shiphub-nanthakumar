import { HttpError } from '../errors.js'
import { createCircuitBreaker } from './circuitBreaker.js'
import { isIndiaPin } from './shipmentDetails.js'
import { recordMapplsLookup, setMapplsMonthlyUsage } from '../../observability/metrics.js'

const provider = 'https://api.mappls.world/v1/search/autosuggest'
const invalid = () => new HttpError(400, 'INVALID_ADDRESS_SEARCH', 'Enter 3 to 150 characters to search for an address.')
const notConfigured = () => new HttpError(503, 'ADDRESS_SEARCH_NOT_CONFIGURED', 'Mappls address search has no server key.')
const wrongKeyType = () => new HttpError(503, 'ADDRESS_SEARCH_KEY_TYPE', 'ShipHub requires a publishable Mappls World key for free-plan search.')
const keyRejected = () => new HttpError(503, 'ADDRESS_SEARCH_KEY_REJECTED', 'Check the Mappls key and its search permissions.')
const unavailable = () => new HttpError(503, 'ADDRESS_SEARCH_UNAVAILABLE', 'Address suggestions are unavailable. Enter the address manually.')
const limited = () => new HttpError(429, 'ADDRESS_SEARCH_LIMITED', 'Address search reached its usage limit. Enter the address manually.')

function text(value, max) {
  const clean = typeof value === 'string' ? value.trim() : ''
  return clean && clean.length <= max && ![...clean].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    ? clean : ''
}

function toAddress({ type, place } = {}) {
  if (!['place', 'pin'].includes(type) || place?.address?.countryCode !== 'IN') return null
  const { address } = place
  const id = text(place.id, 64)
  const street = text(address.line, 150)
  const city = text(address.city, 120)
  const region = text(address.state, 120)
  const postalCode = isIndiaPin(address.pincode) ? address.pincode : ''
  const label = text(place.name, 150) || street || city || region
  if (!id || !label || !(street || city || region || postalCode)) return null
  return { id, label, description: text(address.formatted, 400), street, city, region, postalCode, countryCode: 'IN' }
}

export function createMapplsService({ key, monthlyLimit = 45_000, timeoutMs = 2500, usage, fetchImpl = fetch, now = Date.now }) {
  let pauseUntil = 0
  let keyRejectedUntil = 0
  const breaker = createCircuitBreaker({ resetAfterMs: 30_000, now,
    shouldCountFailure: (error) => error.code === 'ADDRESS_SEARCH_UNAVAILABLE' })

  async function search(input, { signal } = {}) {
    const query = text(input, 150).replace(/\s+/g, ' ')
    if (query.length < 3) throw invalid()
    if (!key) throw notConfigured()
    if (!/^mpk_[A-Za-z0-9_-]+$/.test(key)) throw wrongKeyType()
    if (keyRejectedUntil > now()) throw keyRejected()
    const url = new URL(provider)
    url.search = new URLSearchParams({ q: query, region: 'IN', bbox: '68,6,98,38', limit: '8' }).toString()
    if (pauseUntil > now()) throw limited()

    try {
      return await breaker.execute(async () => {
        signal?.throwIfAborted()
        const used = await usage.reserve(monthlyLimit).catch(() => { throw unavailable() })
        if (used === undefined) {
          recordMapplsLookup('budget_refused')
          throw limited()
        }
        setMapplsMonthlyUsage(used, monthlyLimit)
        signal?.throwIfAborted()
        const deadline = AbortSignal.timeout(timeoutMs)
        const started = now()
        let outcome = 'failure'
        try {
          const response = await fetchImpl(url, {
            headers: { 'X-Mappls-Key': key, Accept: 'application/json' },
            signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
            redirect: 'error',
          })
          if (!response.ok) {
            await response.body?.cancel().catch(() => {})
            if (response.status === 429) {
              outcome = 'provider_limited'
              const retryAfter = response.headers.get('Retry-After') ?? ''
              const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now()
              pauseUntil = Math.max(pauseUntil, now() + Math.max(1000, Number.isFinite(delay) ? delay : 60_000))
              throw limited()
            }
            if ([401, 403].includes(response.status)) {
              outcome = 'credentials'
              keyRejectedUntil = now() + 30_000
              throw keyRejected()
            }
            throw unavailable()
          }
          const payload = await response.json()
          if (!Array.isArray(payload?.items)) throw unavailable()
          const items = new Map()
          for (const row of payload.items) {
            const item = row && toAddress(row)
            if (item && !items.has(item.id)) items.set(item.id, item)
            if (items.size === 8) break
          }
          outcome = 'success'
          return { items: [...items.values()], partial: payload.partial === true }
        } catch (error) {
          if (signal?.aborted) {
            outcome = 'cancelled'
            throw signal.reason
          }
          if (deadline.aborted) outcome = 'timeout'
          throw error instanceof HttpError ? error : unavailable()
        } finally {
          recordMapplsLookup(outcome, (now() - started) / 1000)
        }
      })
    } catch (error) {
      if (signal?.aborted || error instanceof HttpError) throw error
      if (error?.code === 'CARRIER_CIRCUIT_OPEN') recordMapplsLookup('circuit_open')
      throw unavailable()
    }
  }
  return { search }
}
