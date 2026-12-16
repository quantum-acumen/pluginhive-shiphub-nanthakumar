import { getAccessToken, reportUnauthorized } from '../auth/session'

const configuredApiBaseUrl = import.meta.env.VITE_API_BASE_URL ?? ''
const apiBaseUrl = configuredApiBaseUrl
  .replace(/\/api\/v1\/?$/, '')
  .replace(/\/+$/, '')

export class ApiError extends Error {
  code?: string
  details?: string[]
  status?: number
}

interface RequestOptions extends RequestInit {
  skipAccessToken?: boolean
}

const pendingReads = new Map<string, Promise<unknown>>()

export function read<T>(path: string): Promise<T> {
  const key = JSON.stringify([getAccessToken(), path])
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
  const response = await fetch(`${apiBaseUrl}${path}`, { ...init, headers })

  if (!response.ok) {
    if (response.status === 401) reportUnauthorized(headers.get('Authorization'))
    const body = (await response.json().catch(() => null)) as
      | {
          error?: string | {
            code?: string
            message?: string
            details?: string[]
          }
        }
      | null
    const message =
      typeof body?.error === 'string'
        ? body.error
        : body?.error?.message
    const error = new ApiError(message ?? `Request failed (${response.status})`)
    error.status = response.status
    if (typeof body?.error === 'object') {
      error.code = body.error.code
      error.details = body.error.details
    }
    throw error
  }

  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}
