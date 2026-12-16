import { useState } from 'react'
import type { FormEvent } from 'react'
import { useAuth } from '../auth/AuthContext'

function SellerLogin({ passwordReset = false }: { passwordReset?: boolean }) {
  const auth = useAuth()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const notice = auth.status === 'unauthenticated' ? auth : null
  const visibleError = error ?? (!loading ? notice?.error : null)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (loading) return
    setLoading(true)
    setError(null)
    try {
      await auth.login(email, password)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to sign in.')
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
        <p className="eyebrow">SHIPHUB LOGIN</p>
        {passwordReset && <p className="message success" role="status">Password updated. Sign in with your new password.</p>}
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
          {visibleError && <p className="message error" role="alert">{visibleError}</p>}
          <button className="create-button auth-submit" disabled={loading}>
            {loading ? 'Please wait…' : 'Sign in'}
          </button>
        </form>
      </section>
    </main>
  )
}

export default SellerLogin
