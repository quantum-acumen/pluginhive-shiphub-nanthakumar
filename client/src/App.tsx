import { lazy, Suspense } from 'react'
import { useAuth } from './auth/AuthContext'
import SellerLogin from './components/SellerLogin'
import './App.css'

const SellerDashboard = lazy(() => import('./components/SellerDashboard'))
const SetSellerPassword = lazy(() => import('./components/SetSellerPassword'))

export default function App() {
  const { isLoading, requiresPasswordChange, isAuthenticated } = useAuth()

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
  if (!isAuthenticated) return <SellerLogin />

  return (
    <Suspense fallback={<main className="auth-page"><p role="status">Loading dashboard…</p></main>}>
      <SellerDashboard />
    </Suspense>
  )
}
