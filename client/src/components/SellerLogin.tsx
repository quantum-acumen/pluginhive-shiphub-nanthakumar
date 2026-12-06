import { useState } from 'react'
import type { FormEvent } from 'react'
import {
  loginSeller,
  registerSeller,
} from '../api/auth'
import type { SellerAccount } from '../api/auth'

interface SellerLoginProps {
  onAuthenticated: (seller: SellerAccount) => void
  initialError?: string | null
}

function SellerLogin({ onAuthenticated, initialError }: SellerLoginProps) {
  const [registering, setRegistering] = useState(false)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [address, setAddress] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(initialError ?? null)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setLoading(true)
    setError(null)
    try {
      const seller = registering
        ? await registerSeller({ name, email, password, address })
        : await loginSeller(email, password)
      onAuthenticated(seller)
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
        <p className="eyebrow">SELLER PORTAL</p>
        <h1 id="auth-heading">
          {registering ? 'Create your seller account' : 'Welcome back'}
        </h1>
        <p className="auth-description">
          {registering
            ? 'Set up an account to manage your shipments.'
            : 'Sign in to manage your shipping orders.'}
        </p>
        <form className="auth-form" onSubmit={submit}>
          {registering && (
            <>
              <label htmlFor="seller-name">
                Seller name
                <input
                  id="seller-name"
                  autoComplete="organization"
                  maxLength={120}
                  required
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <label htmlFor="seller-address">
                Business address <span className="optional-label">Optional</span>
                <input
                  id="seller-address"
                  autoComplete="street-address"
                  maxLength={500}
                  value={address}
                  onChange={(event) => setAddress(event.target.value)}
                />
              </label>
            </>
          )}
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
              autoComplete={registering ? 'new-password' : 'current-password'}
              minLength={8}
              maxLength={128}
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            {registering && (
              <span className="field-hint">Use at least 8 characters.</span>
            )}
          </label>
          {error && <p className="message error" role="alert">{error}</p>}
          <button className="create-button auth-submit" disabled={loading}>
            {loading
              ? 'Please wait…'
              : registering
                ? 'Create account'
                : 'Sign in'}
          </button>
        </form>
        <p className="auth-toggle">
          {registering ? 'Already have an account?' : 'New to ShipHub?'}{' '}
          <button
            className="text-button"
            type="button"
            disabled={loading}
            onClick={() => {
              setRegistering((current) => !current)
              setError(null)
            }}
          >
            {registering ? 'Sign in' : 'Create a seller account'}
          </button>
        </p>
      </section>
    </main>
  )
}

export default SellerLogin
