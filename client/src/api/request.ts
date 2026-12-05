const configuredApiBaseUrl = import.meta.env.VITE_API_BASE_URL ?? ''
const apiBaseUrl = configuredApiBaseUrl
  .replace(/\/api\/v1\/?$/, '')
  .replace(/\/+$/, '')

export class ApiError extends Error {
  code?: string
  details?: string[]
}

export async function request<T>(
  path: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(`${apiBaseUrl}${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  })

  if (!response.ok) {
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
    if (typeof body?.error === 'object') {
      error.code = body.error.code
      error.details = body.error.details
    }
    throw error
  }

  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}
