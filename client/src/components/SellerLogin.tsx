import ErrorMessage from './common/ErrorMessage'
import { errorMessage } from '../utils/errorHandler'
import { useState } from 'react'
import type { FormEvent } from 'react'
import { useAuth } from '../auth/AuthContext'

function SellerLogin() {
  const auth = useAuth()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dismissedNotice, setDismissedNotice] = useState(false)
  const notice = auth.status === 'unauthenticated' ? auth : null
  const visibleError = error ?? (!dismissedNotice ? notice?.error : null)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (loading) return
    setLoading(true)
    setError(null)
    setDismissedNotice(true)
    try {
      await auth.login(email, password)
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to sign in.'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <main className="auth-page">
      <section className="auth-card" aria-labelledby="auth-heading">
        <a className="brand auth-brand" href="#/">
          <span className="brand-mark" aria-hidden="true">S</span>
          <span>ShipHub Login</span>
        </a>
        {/* <h1 className="eyebrow" id="auth-heading">ShipHub login</h1> */}
        {notice?.successMessage && <p className="message success" role="status">{notice.successMessage}</p>}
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
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          <label htmlFor="seller-password">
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
          </label>
          <ErrorMessage message={visibleError} onClose={() => { setError(null); setDismissedNotice(true) }} />
          <button className="create-button auth-submit" disabled={loading}>
            {loading ? 'Please wait…' : 'Sign in'}
          </button>
        </form>
      </section>
    </main>
  )
}

export default SellerLogin
