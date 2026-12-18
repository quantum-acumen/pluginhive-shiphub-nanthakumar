import ErrorMessage from './common/ErrorMessage'
import { errorMessage } from '../utils/errorHandler'
import { useState } from 'react'
import type { FormEvent } from 'react'
import { useAuth } from '../auth/AuthContext'

export default function SetSellerPassword() {
  const { changePassword, logout } = useAuth()
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submitting) return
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
      await changePassword(password, confirmation)
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to set your new password.'))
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
          {error && <ErrorMessage message={error} />}
          <button className="create-button auth-submit" disabled={submitting}>
            {submitting ? 'Saving…' : 'Submit'}
          </button>
          <button className="secondary-button" type="button" disabled={submitting} onClick={logout}>
            Back to sign in
          </button>
        </form>
      </section>
    </main>
  )
}
