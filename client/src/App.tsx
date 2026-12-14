import { lazy, Suspense, useEffect, useState } from 'react'
import { clearSession, getCurrentUser, hasPendingPasswordChange } from './api/auth'
import type { AuthUser } from './api/auth'
import { getAccessToken } from './api/request'
import SellerLogin from './components/SellerLogin'
import './App.css'

const SellerDashboard = lazy(() => import('./components/SellerDashboard'))
const SetSellerPassword = lazy(() => import('./components/SetSellerPassword'))

function App() {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [passwordChangePending, setPasswordChangePending] = useState(hasPendingPasswordChange)
  const [authLoading, setAuthLoading] = useState(() => Boolean(getAccessToken()))
  const [authError, setAuthError] = useState<string | null>(null)
  const [successMessage, setSuccessMessage] = useState<string | null>(null)

  const returnToSignIn = (message: string | null = null) => {
    clearSession()
    setUser(null)
    setPasswordChangePending(false)
    setAuthError(null)
    setSuccessMessage(message)
    window.location.hash = '/'
  }

  useEffect(() => {
    let active = true
    const handleUnauthorized = () => {
      clearSession()
      if (active) {
        setUser(null)
        setPasswordChangePending(false)
        setSuccessMessage(null)
        setAuthError('Your session has expired. Please sign in again.')
        window.location.hash = '/'
      }
    }

    window.addEventListener('shiphub:unauthorized', handleUnauthorized)
    if (getAccessToken()) {
      getCurrentUser()
        .then((currentUser) => {
          if (active) setUser(currentUser)
        })
        .catch((cause: unknown) => {
          if (active) {
            setAuthError(
              cause instanceof Error
                ? cause.message
                : 'Unable to verify your seller session.',
            )
          }
        })
        .finally(() => {
          if (active) setAuthLoading(false)
        })
    }

    return () => {
      active = false
      window.removeEventListener('shiphub:unauthorized', handleUnauthorized)
    }
  }, [])

  if (authLoading) {
    return <main className="auth-page"><p role="status">Checking seller session…</p></main>
  }
  if (passwordChangePending) {
    return (
      <Suspense fallback={<main className="auth-page"><p role="status">Loading password setup…</p></main>}>
        <SetSellerPassword
          onComplete={() => returnToSignIn('Password updated. Sign in with your new password.')}
          onBackToLogin={() => returnToSignIn()}
        />
      </Suspense>
    )
  }
  if (!user) {
    return (
      <SellerLogin
        initialError={authError}
        successMessage={successMessage}
        onSignIn={(result) => {
          setAuthError(null)
          setSuccessMessage(null)
          if (result.status === 'password-change') {
            setPasswordChangePending(true)
            window.location.hash = '/set-password'
          } else {
            setUser(result.user)
          }
        }}
      />
    )
  }
  return (
    <Suspense fallback={<main className="auth-page"><p role="status">Loading dashboard…</p></main>}>
      <SellerDashboard user={user} onLogout={() => returnToSignIn()} />
    </Suspense>
  )
}

export default App
