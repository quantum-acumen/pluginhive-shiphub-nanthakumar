import { useState } from 'react'
import type { FormEvent } from 'react'
import { changeSellerPassword } from '../api/auth'

interface SetSellerPasswordProps {
  onComplete: () => void
  onBackToLogin: () => void
}

export default function SetSellerPassword({ onComplete, onBackToLogin }: SetSellerPasswordProps) {
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if ([...password.trim()].length < 15 || password.length > 128) {
      setError('Use a password with at least 15 characters and at most 128.')
      return
    }
    if (password !== confirmation) {
      setError('The passwords do not match.')
      return
    }
    setError(null)
    setSubmitting(true)
    try {
      await changeSellerPassword(password, confirmation)
      onComplete()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to set your new password.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className="auth-page">
      <section className="auth-card" aria-labelledby="set-password-heading">
        <h1 id="set-password-heading">Set New Password</h1>
        <p id="password-requirements">Use a passphrase of at least 15 characters to replace your temporary password.</p>
        <form className="auth-form" onSubmit={submit}>
          <label htmlFor="new-seller-password">
            New Password
            <input
              id="new-seller-password"
              type="password"
              autoComplete="new-password"
              aria-describedby="password-requirements"
              maxLength={128}
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          <label htmlFor="confirm-seller-password">
            Confirm Password
            <input
              id="confirm-seller-password"
              type="password"
              autoComplete="new-password"
              maxLength={128}
              required
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
            />
          </label>
          {error && <p className="message error" role="alert">{error}</p>}
          <button className="create-button auth-submit" disabled={submitting}>
            {submitting ? 'Saving…' : 'Submit'}
          </button>
          <button className="secondary-button" type="button" disabled={submitting} onClick={onBackToLogin}>
            Back to sign in
          </button>
        </form>
      </section>
    </main>
  )
}
