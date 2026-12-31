import { getAccessToken, reportUnauthorized } from '../auth/session'
import { ApiError, normalizeApiError } from '../utils/errorHandler'

const configuredApiBaseUrl = import.meta.env.VITE_API_BASE_URL ?? ''
const apiBaseUrl = configuredApiBaseUrl
  .replace(/\/api\/v1\/?$/, '')
  .replace(/\/+$/, '')

interface RequestOptions extends RequestInit {
  skipAccessToken?: boolean
}

const pendingReads = new Map<string, Promise<unknown>>()

export function read<T>(path: string, revision = 0): Promise<T> {
  const key = JSON.stringify([getAccessToken(), path, revision])
  const pending = pendingReads.get(key)
  if (pending) return pending as Promise<T>

  const result = request<T>(path).finally(() => pendingReads.delete(key))
  pendingReads.set(key, result)
  return result
}

export async function request<T>(
  path: string,
  { skipAccessToken = false, ...init }: RequestOptions = {},
): Promise<T> {
  const token = skipAccessToken ? null : getAccessToken()
  const headers = new Headers(init.headers)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  // Order Step 04A.3 -> Attach the session JWT before fetch. The create form owns retries of this mutation.
  if (token && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`)
  // Error Handling Step 01 -> request sends REST requests and the POST /graphql transport.
  const deadline = AbortSignal.timeout(30_000)
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline
  const timeoutError = () => new ApiError('The request timed out. Please try again.', { code: 'REQUEST_TIMEOUT' })
  let response: Response
  try {
    response = await fetch(`${apiBaseUrl}${path}`, { ...init, headers, signal })
  } catch {
    if (deadline.aborted) throw timeoutError()
    throw new ApiError('Unable to connect. Check your connection and try again.', { code: 'NETWORK_ERROR' })
  }

  if (!response.ok) {
    // Error Handling Step 02 -> Normalize failed HTTP responses before rejecting the request.
    if (response.status === 401) reportUnauthorized(headers.get('Authorization'))
    const body: unknown = await response.json().catch(() => null)
    if (deadline.aborted) throw timeoutError()
    throw normalizeApiError(body, response.status, path === '/api/v1/auth/login')
  }

  if (response.status === 204) return undefined as T
  try {
    return await response.json() as T
  } catch {
    if (deadline.aborted) throw timeoutError()
    throw normalizeApiError(undefined, 502)
  }
}
