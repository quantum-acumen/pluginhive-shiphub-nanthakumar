import { useState } from 'react'
import type { FormEvent } from 'react'
import { loginSeller } from '../api/auth'
import type { SignInResult } from '../api/auth'

interface SellerLoginProps {
  onSignIn: (result: SignInResult) => void
  initialError?: string | null
  successMessage?: string | null
}

function SellerLogin({ onSignIn, initialError, successMessage }: SellerLoginProps) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(initialError ?? null)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setLoading(true)
    setError(null)
    try {
      onSignIn(await loginSeller(email, password))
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
        {successMessage && <p className="message success" role="status">{successMessage}</p>}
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
          {error && <p className="message error" role="alert">{error}</p>}
          <button className="create-button auth-submit" disabled={loading}>
            {loading ? 'Please wait…' : 'Sign in'}
          </button>
        </form>
      </section>
    </main>
  )
}

export default SellerLogin
