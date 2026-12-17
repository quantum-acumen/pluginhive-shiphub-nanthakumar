import ErrorMessage from './common/ErrorMessage'
import { errorMessage } from '../utils/errorHandler'
import { useState } from 'react'
import type { FormEvent } from 'react'
import { useAuth } from '../auth/AuthContext'
import { requestSellerPasswordReset } from '../api/auth'

function SellerLogin({ passwordReset = false }: { passwordReset?: boolean }) {
  const auth = useAuth()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [mode, setMode] = useState<'login' | 'reset'>('login')
  const [sent, setSent] = useState(false)
  const [dismissedNotice, setDismissedNotice] = useState(false)
  const notice = auth.status === 'unauthenticated' ? auth : null
  const visibleError = error ?? (!dismissedNotice && mode === 'login' ? notice?.error : null)

  function changeMode() {
    setMode((current) => current === 'login' ? 'reset' : 'login')
    setError(null)
    setDismissedNotice(true)
    setPassword('')
    setSent(false)
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (loading || sent) return
    setLoading(true)
    setError(null)
    setSent(false)
    setDismissedNotice(true)
    try {
      if (mode === 'reset') {
        await requestSellerPasswordReset(email)
        setSent(true)
      } else {
        await auth.login(email, password)
      }
    } catch (cause) {
      setError(errorMessage(cause, mode === 'reset' ? 'Unable to request a password reset.' : 'Unable to sign in.'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <main className="auth-page">
      <section className="auth-card" aria-labelledby="auth-heading">
        <a className="brand auth-brand" href="#/">
          <span className="brand-mark" aria-hidden="true">S</span>
          <span>ShipHub</span>
        </a>
        <h1 className="eyebrow" id="auth-heading">{mode === 'login' ? 'ShipHub login' : 'Request a password reset'}</h1>
        {mode === 'login' && passwordReset && <p className="message success" role="status">Password updated. Sign in with your new password.</p>}
        {mode === 'login' && notice?.successMessage && <p className="message success" role="status">{notice.successMessage}</p>}
        <form className="auth-form" onSubmit={submit}>
          <label htmlFor="seller-email">
            Email
            <input
              id="seller-email"
              type="email"
              autoComplete="email"
              maxLength={254}
              required
              value={email}
              onChange={(event) => { setEmail(event.target.value); setSent(false) }}
            />
          </label>
          {mode === 'login' && <label htmlFor="seller-password">
            Password
            <input
              id="seller-password"
              type="password"
              autoComplete="current-password"
              minLength={8}
              maxLength={128}
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>}
          <ErrorMessage message={visibleError} onClose={() => { setError(null); setDismissedNotice(true) }} />
          {sent && <ErrorMessage type="info" message="If the email belongs to an eligible seller, an administrator will review the request." />}
          <button className="create-button auth-submit" disabled={loading || sent}>
            {loading ? 'Please wait…' : mode === 'login' ? 'Sign in' : 'Request reset'}
          </button>
          <button className="secondary-button" type="button" disabled={loading} onClick={changeMode}>
            {mode === 'login' ? 'Forgot password?' : 'Back to sign in'}
          </button>
        </form>
      </section>
    </main>
  )
}

export default SellerLogin
