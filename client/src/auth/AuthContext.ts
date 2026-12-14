import { createContext, useContext } from 'react'
import type { AuthUser } from '../api/auth'

export type AuthState =
  | { status: 'loading' | 'password-change'; user: null }
  | { status: 'unauthenticated'; user: null; error?: string; successMessage?: string }
  | { status: 'authenticated'; user: AuthUser }

export type AuthContextValue = AuthState & {
  role: AuthUser['role'] | null
  isAuthenticated: boolean
  isLoading: boolean
  requiresPasswordChange: boolean
  getAccessToken: () => string | null
  login: (email: string, password: string) => Promise<void>
  logout: () => void
  changePassword: (password: string, confirmation: string) => Promise<void>
}

export const AuthContext = createContext<AuthContextValue | null>(null)

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext)
  if (!context) throw new Error('useAuth must be used inside AuthProvider.')
  return context
}
