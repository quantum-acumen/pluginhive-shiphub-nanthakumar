import { ApiError, request } from './request'

export interface AuthUser {
  id: string
  name: string
  email: string
  role: 'admin' | 'seller'
  sellerId: string | null
}

type AuthSession =
  | { user: AuthUser; token: string }
  | { user: AuthUser; passwordChangeToken: string }

export type SignInResult =
  | { status: 'authenticated'; user: AuthUser }
  | { status: 'password-change' }

const passwordChangeTokenKey = 'shiphub.passwordChangeToken'

export interface SellerRegistration {
  name: string
  email: string
  password: string
  address?: string
}

function saveSession(session: AuthSession): SignInResult {
  clearSession()
  if ('passwordChangeToken' in session) {
    sessionStorage.setItem(passwordChangeTokenKey, session.passwordChangeToken)
    return { status: 'password-change' }
  }
  sessionStorage.setItem('shiphub.accessToken', session.token)
  return { status: 'authenticated', user: session.user }
}

export async function registerSeller(
  input: SellerRegistration,
): Promise<SignInResult> {
  return saveSession(
    await request<AuthSession>('/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  )
}

async function passwordEncryptionKey(): Promise<CryptoKey> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new Error('Sign-in requires HTTPS or localhost.')
  }
  const publicKey = document.querySelector<HTMLMetaElement>('meta[name="shiphub-login-key"]')?.content
  if (!publicKey) {
    throw new Error('Sign-in is unavailable. Reload the page and try again.')
  }
  return subtle.importKey(
    'spki',
    Uint8Array.from(atob(publicKey), (character) => character.charCodeAt(0)),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt'],
  )
}

async function encryptPassword(key: CryptoKey, password: string, label: [number | string, string]) {
  // UTF-16LE preserves each code unit and fits the existing 128-character limit in RSA-OAEP.
  const passwordBytes = new DataView(new ArrayBuffer(password.length * 2))
  for (let index = 0; index < password.length; index += 1) {
    passwordBytes.setUint16(index * 2, password.charCodeAt(index), true)
  }
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'RSA-OAEP', label: new TextEncoder().encode(JSON.stringify(label)) },
    key,
    passwordBytes,
  )
  return btoa(String.fromCharCode(...new Uint8Array(ciphertext)))
}

export async function loginSeller(email: string, password: string): Promise<SignInResult> {
  const key = await passwordEncryptionKey()
  const sentAt = Date.now()
  const encryptedPassword = await encryptPassword(key, password, [sentAt, email])
  return saveSession(
    await request<AuthSession>('/api/v1/auth/login', {
      method: 'POST',
      redirect: 'error',
      body: JSON.stringify({ email, sentAt, encryptedPassword }),
    }),
  )
}

export function hasPendingPasswordChange(): boolean {
  return Boolean(sessionStorage.getItem(passwordChangeTokenKey))
}

export async function changeSellerPassword(password: string, confirmation: string): Promise<void> {
  const token = sessionStorage.getItem(passwordChangeTokenKey)
  if (!token) throw new Error('Sign in again to set a new password.')
  const key = await passwordEncryptionKey()
  const [encryptedPassword, encryptedConfirmation] = await Promise.all([
    encryptPassword(key, password, [token, 'new-password']),
    encryptPassword(key, confirmation, [token, 'confirm-password']),
  ])
  await request<void>('/api/v1/auth/password/change', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    body: JSON.stringify({ encryptedPassword, encryptedConfirmation }),
  })
  clearSession()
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
  sessionStorage.removeItem(passwordChangeTokenKey)
}

export const getCurrentSeller = getCurrentUser
export const clearSellerSession = clearSession
