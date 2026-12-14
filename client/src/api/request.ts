const configuredApiBaseUrl = import.meta.env.VITE_API_BASE_URL ?? ''
const apiBaseUrl = configuredApiBaseUrl
  .replace(/\/api\/v1\/?$/, '')
  .replace(/\/+$/, '')

export class ApiError extends Error {
  code?: string
  details?: string[]
  status?: number
}

export function getAccessToken(): string | null {
  return typeof sessionStorage === 'undefined' ? null : sessionStorage.getItem('shiphub.accessToken')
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
  init?: RequestInit,
): Promise<T> {
  const token = getAccessToken()
  const response = await fetch(`${apiBaseUrl}${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  })

  if (!response.ok) {
    if (response.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('shiphub:unauthorized'))
    }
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
