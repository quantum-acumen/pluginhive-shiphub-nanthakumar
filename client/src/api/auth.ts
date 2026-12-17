import { read, request } from './request'
import { ApiError } from '../utils/errorHandler'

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

export interface SellerRegistration {
  name: string
  email: string
  password: string
  address?: string
}

export function registerSeller(input: SellerRegistration): Promise<AuthSession> {
  return request<AuthSession>('/api/v1/auth/register', {
    method: 'POST',
    skipAccessToken: true,
    body: JSON.stringify(input),
  })
}

async function passwordEncryptionKey(): Promise<CryptoKey> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new ApiError('Sign-in requires HTTPS or localhost.')
  }
  const publicKey = document.querySelector<HTMLMetaElement>('meta[name="shiphub-login-key"]')?.content
  if (!publicKey) {
    throw new ApiError('Sign-in is unavailable. Reload the page and try again.')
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

export async function loginSeller(email: string, password: string): Promise<AuthSession> {
  const key = await passwordEncryptionKey()
  const sentAt = Date.now()
  const encryptedPassword = await encryptPassword(key, password, [sentAt, email])
  return request<AuthSession>('/api/v1/auth/login', {
    method: 'POST',
    redirect: 'error',
    skipAccessToken: true,
    body: JSON.stringify({ email, sentAt, encryptedPassword }),
  })
}

export async function changeSellerPassword(token: string, password: string, confirmation: string, reset = false): Promise<void> {
  const key = await passwordEncryptionKey()
  const [encryptedPassword, encryptedConfirmation] = await Promise.all([
    encryptPassword(key, password, [token, 'new-password']),
    encryptPassword(key, confirmation, [token, 'confirm-password']),
  ])
  await request<void>(reset ? '/api/v1/auth/password/reset/complete' : '/api/v1/auth/password/change', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    body: JSON.stringify({ encryptedPassword, encryptedConfirmation }),
  })
}

export function getCurrentUser(): Promise<AuthUser> {
  return read<AuthUser>('/api/v1/auth/me')
}

export function validateSellerPasswordReset(token: string) {
  return request<void>('/api/v1/auth/password/reset/validate', {
    skipAccessToken: true, headers: { Authorization: `Bearer ${token}` }, redirect: 'error',
  })
}

export function requestSellerPasswordReset(email: string) {
  return request<{ message: string }>('/api/v1/auth/password/reset/request', {
    method: 'POST', skipAccessToken: true, body: JSON.stringify({ email }),
  })
}

export type ResetStatus = 'Pending' | 'Approved' | 'Rejected' | 'Expired' | 'Completed'

export interface ResetRequest {
  id: string
  name: string
  email: string
  status: ResetStatus
  requestedAt: string
  delivery?: 'Sending' | 'Sent' | 'Failed'
}

type ResetReview =
  | { decision: 'approve'; verified: true }
  | { decision: 'reject'; reason: string }
  | { decision: 'resend' }

export function listPasswordResets(page: number, status: ResetStatus) {
  return read<{ data: ResetRequest[]; pagination: { page: number; totalPages: number; pageSize: number } }>(
    `/api/v1/admin/password-resets?page=${page}&status=${status}`,
  )
}

export function reviewPasswordReset(id: string, review: ResetReview) {
  return request<ResetRequest>(`/api/v1/admin/password-resets/${encodeURIComponent(id)}`, {
    method: 'PATCH', body: JSON.stringify(review),
  })
}
