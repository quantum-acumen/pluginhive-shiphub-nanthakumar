import { ApiError, request } from './request'

export interface SellerAccount {
  id: string
  name: string
  email: string
  role: 'seller'
  sellerId: string
}

interface SellerSession {
  user: SellerAccount
  token: string
}

export interface SellerRegistration {
  name: string
  email: string
  password: string
  address?: string
}

function saveSession(session: SellerSession): SellerAccount {
  sessionStorage.setItem('shiphub.accessToken', session.token)
  return session.user
}

export async function registerSeller(
  input: SellerRegistration,
): Promise<SellerAccount> {
  return saveSession(
    await request<SellerSession>('/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  )
}

export async function loginSeller(
  email: string,
  password: string,
): Promise<SellerAccount> {
  return saveSession(
    await request<SellerSession>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  )
}

export async function getCurrentSeller(): Promise<SellerAccount | null> {
  if (!sessionStorage.getItem('shiphub.accessToken')) return null
  try {
    return await request<SellerAccount>('/api/v1/auth/me')
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      clearSellerSession()
      return null
    }
    throw error
  }
}

export function clearSellerSession(): void {
  sessionStorage.removeItem('shiphub.accessToken')
}
