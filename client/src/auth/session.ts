const accessTokenKey = 'shiphub.accessToken'
const passwordChangeTokenKey = 'shiphub.passwordChangeToken'

export const unauthorizedEvent = 'shiphub:unauthorized'

type Session = {
  kind: 'access' | 'password-change'
  token: string
}

export function getSession(): Session | null {
  if (typeof sessionStorage === 'undefined') return null
  const passwordChangeToken = sessionStorage.getItem(passwordChangeTokenKey)
  if (passwordChangeToken) return { kind: 'password-change', token: passwordChangeToken }
  const accessToken = sessionStorage.getItem(accessTokenKey)
  return accessToken ? { kind: 'access', token: accessToken } : null
}

export function getAccessToken(): string | null {
  const session = getSession()
  return session?.kind === 'access' ? session.token : null
}

export function clearSession(): void {
  sessionStorage.removeItem(accessTokenKey)
  sessionStorage.removeItem(passwordChangeTokenKey)
}

export function storeSession({ kind, token }: Session): void {
  clearSession()
  sessionStorage.setItem(kind === 'access' ? accessTokenKey : passwordChangeTokenKey, token)
}

export function reportUnauthorized(authorization: string | null): void {
  if (typeof window === 'undefined') return
  const session = getSession()
  if (session && authorization === `Bearer ${session.token}`) {
    window.dispatchEvent(new Event(unauthorizedEvent))
  }
}

export function sessionExpiresAt(token: string): number | null {
  const payload = token.split('.')[1]
  if (!payload) return null
  try {
    const { exp } = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')))
    // The claim is a timer hint. The API validates the signed token and the account.
    return Number.isSafeInteger(exp) && exp > 0 ? exp * 1000 : null
  } catch {
    return null
  }
}
