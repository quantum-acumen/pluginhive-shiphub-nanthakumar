import { ApiError, errorMessage, sessionExpiredMessage } from '../utils/errorHandler'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { changeSellerPassword, getCurrentUser, loginSeller } from '../api/auth'
import { AuthContext } from './AuthContext'
import type { AuthContextValue, AuthState } from './AuthContext'
import {
  clearSession, getAccessToken, getSession, sessionExpiresAt, storeSession, unauthorizedEvent,
} from './session'

function initialAuthState(): AuthState {
  const session = getSession()
  if (!session) return { status: 'unauthenticated', user: null }
  const expiresAt = sessionExpiresAt(session.token)
  if (session.kind === 'password-change' && (expiresAt === null || expiresAt > Date.now())) {
    return { status: 'password-change', user: null }
  }
  return { status: 'loading', user: null }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState(initialAuthState)
  const revision = useRef(0)

  const returnToLogin = useCallback((notice?: { error?: string; successMessage?: string }) => {
    revision.current += 1
    clearSession()
    setState({ status: 'unauthenticated', user: null, ...notice })
    window.location.hash = '/'
  }, [])

  const logout = useCallback(() => returnToLogin(), [returnToLogin])
  const expireSession = useCallback(() => returnToLogin({ error: sessionExpiredMessage }), [returnToLogin])

  useEffect(() => {
    let active = true
    const session = getSession()
    const currentRevision = revision.current
    window.addEventListener(unauthorizedEvent, expireSession)

    if (session && !window.location.hash.startsWith('#/reset-password/')) {
      const expiresAt = sessionExpiresAt(session.token)
      if (expiresAt === null || expiresAt > Date.now()) {
        if (session.kind === 'password-change') {
          window.location.hash = '/set-password'
        } else {
          getCurrentUser()
            .then((user) => {
              if (active && revision.current === currentRevision) {
                setState({ status: 'authenticated', user })
              }
            })
            .catch((cause: unknown) => {
              if (active && revision.current === currentRevision) {
                returnToLogin({
                  error: errorMessage(cause, 'Unable to verify your seller session.'),
                })
              }
            })
        }
      }
    }

    return () => {
      active = false
      window.removeEventListener(unauthorizedEvent, expireSession)
    }
  }, [expireSession, returnToLogin])

  useEffect(() => {
    if (state.status === 'unauthenticated' || window.location.hash.startsWith('#/reset-password/')) return
    const session = getSession()
    if (!session) return
    const expiresAt = sessionExpiresAt(session.token)
    if (expiresAt === null) return

    const timer = window.setTimeout(() => {
      if (getSession()?.token === session.token) expireSession()
    }, Math.max(0, expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [state, expireSession])

  const login = useCallback(async (email: string, password: string) => {
    const currentRevision = ++revision.current
    const session = await loginSeller(email, password)
    if (revision.current !== currentRevision) return
    if ('passwordChangeToken' in session) {
      storeSession({ kind: 'password-change', token: session.passwordChangeToken })
      setState({ status: 'password-change', user: null })
      window.location.hash = '/set-password'
    } else {
      storeSession({ kind: 'access', token: session.token })
      setState({ status: 'authenticated', user: session.user })
    }
  }, [])

  const changePassword = useCallback(async (password: string, confirmation: string) => {
    const session = getSession()
    if (session?.kind !== 'password-change') throw new ApiError('Sign in again to set a new password.', { status: 401 })
    const currentRevision = revision.current
    await changeSellerPassword(session.token, password, confirmation)
    if (revision.current === currentRevision) {
      returnToLogin({ successMessage: 'Password updated. Sign in with your new password.' })
    }
  }, [returnToLogin])

  const value = useMemo<AuthContextValue>(() => ({
    ...state,
    role: state.user?.role ?? null,
    isAuthenticated: state.status === 'authenticated',
    isLoading: state.status === 'loading',
    requiresPasswordChange: state.status === 'password-change',
    getAccessToken,
    login,
    logout,
    changePassword,
  }), [state, login, logout, changePassword])

  return <AuthContext value={value}>{children}</AuthContext>
}
