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
  return saveSession(
    await request<AuthSession>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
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
