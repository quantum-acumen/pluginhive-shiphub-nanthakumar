import { lazy, Suspense, useEffect, useState } from 'react'
import { useAuth } from './auth/AuthContext'
import SellerLogin from './components/SellerLogin'
import './App.css'

const SellerDashboard = lazy(() => import('./components/SellerDashboard'))
const SetSellerPassword = lazy(() => import('./components/SetSellerPassword'))

export default function App() {
  const { isLoading, requiresPasswordChange, isAuthenticated, logout } = useAuth()
  const [hash, setHash] = useState(() => window.location.hash)
  const [passwordReset, setPasswordReset] = useState(false)

  useEffect(() => {
    const syncHash = () => setHash(window.location.hash)
    window.addEventListener('hashchange', syncHash)
    return () => window.removeEventListener('hashchange', syncHash)
  }, [])

  const prefix = '#/reset-password/'
  if (hash.startsWith(prefix)) {
    return (
      <Suspense fallback={<main className="auth-page"><p role="status">Loading password reset…</p></main>}>
        <SetSellerPassword key={hash} reset={{ token: hash.slice(prefix.length), onFinish: (completed) => {
          setPasswordReset(completed)
          logout()
          window.history.replaceState(null, '', '#/')
          setHash('#/')
        } }} />
      </Suspense>
    )
  }

  if (isLoading) {
    return <main className="auth-page"><p role="status">Checking seller session…</p></main>
  }
  if (requiresPasswordChange) {
    return (
      <Suspense fallback={<main className="auth-page"><p role="status">Loading password setup…</p></main>}>
        <SetSellerPassword />
      </Suspense>
    )
  }
  if (!isAuthenticated) return <SellerLogin passwordReset={passwordReset} />

  return (
    <Suspense fallback={<main className="auth-page"><p role="status">Loading dashboard…</p></main>}>
      <SellerDashboard />
    </Suspense>
  )
}
