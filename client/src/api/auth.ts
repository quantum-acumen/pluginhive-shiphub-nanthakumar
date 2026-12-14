import { ApiError, request } from './request'

export interface AuthUser {
  id: string
  name: string
  email: string
  role: 'admin' | 'seller'
  sellerId: string | null
}

interface AuthSession {
  user: AuthUser
  token: string
}

export interface SellerRegistration {
  name: string
  email: string
  password: string
  address?: string
}

function saveSession(session: AuthSession): AuthUser {
  sessionStorage.setItem('shiphub.accessToken', session.token)
  return session.user
}

export async function registerSeller(
  input: SellerRegistration,
): Promise<AuthUser> {
  return saveSession(
    await request<AuthSession>('/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  )
}

export async function loginSeller(
  email: string,
  password: string,
): Promise<AuthUser> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new Error('Sign-in requires HTTPS or localhost.')
  }
  const publicKey = document.querySelector<HTMLMetaElement>('meta[name="shiphub-login-key"]')?.content
  if (!publicKey) {
    throw new Error('Sign-in is unavailable. Reload the page and try again.')
  }
  const key = await subtle.importKey(
    'spki',
    Uint8Array.from(atob(publicKey), (character) => character.charCodeAt(0)),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt'],
  )
  // UTF-16LE preserves each code unit and fits the existing 128-character limit in RSA-OAEP.
  const passwordBytes = new DataView(new ArrayBuffer(password.length * 2))
  for (let index = 0; index < password.length; index += 1) {
    passwordBytes.setUint16(index * 2, password.charCodeAt(index), true)
  }
  const sentAt = Date.now()
  const ciphertext = await subtle.encrypt(
    { name: 'RSA-OAEP', label: new TextEncoder().encode(JSON.stringify([sentAt, email])) },
    key,
    passwordBytes,
  )
  const encryptedPassword = btoa(String.fromCharCode(...new Uint8Array(ciphertext)))
  return saveSession(
    await request<AuthSession>('/api/v1/auth/login', {
      method: 'POST',
      redirect: 'error',
      body: JSON.stringify({ email, sentAt, encryptedPassword }),
    }),
  )
}

export async function getCurrentUser(): Promise<AuthUser | null> {
  if (!sessionStorage.getItem('shiphub.accessToken')) return null
  try {
    return await request<AuthUser>('/api/v1/auth/me')
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      clearSession()
      return null
    }
    throw error
  }
}

export function clearSession(): void {
  sessionStorage.removeItem('shiphub.accessToken')
}

export const getCurrentSeller = getCurrentUser
export const clearSellerSession = clearSession
