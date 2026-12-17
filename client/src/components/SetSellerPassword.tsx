import ErrorMessage from './common/ErrorMessage'
import { errorMessage } from '../utils/errorHandler'
import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { changeSellerPassword, validateSellerPasswordReset } from '../api/auth'
import { useAuth } from '../auth/AuthContext'

export default function SetSellerPassword({ reset }: { reset?: { token: string; onFinish: (completed: boolean) => void } }) {
  const { changePassword, logout } = useAuth()
  const token = reset?.token
  const [validation, setValidation] = useState<{ token: string; error?: string }>()
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!token) return
    let active = true
    validateSellerPasswordReset(token).then(() => {
      if (active) setValidation({ token })
    }).catch((cause: unknown) => {
      if (active) setValidation({ token, error: errorMessage(cause, 'Unable to validate the reset link.') })
    })
    return () => { active = false }
  }, [token])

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
      if (reset) {
        await changeSellerPassword(reset.token, password, confirmation, true)
        reset.onFinish(true)
      } else {
        await changePassword(password, confirmation)
      }
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to set your new password.'))
    } finally {
      setSubmitting(false)
    }
  }

  const goBack = () => reset ? reset.onFinish(false) : logout()
  const validating = Boolean(token && validation?.token !== token)
  const linkError = token && validation?.token === token ? validation.error : undefined

  return (
    <main className="auth-page">
      <section className="auth-card" aria-labelledby="set-password-heading">
        <h1 id="set-password-heading">Set New Password</h1>
        {validating ? <p role="status">Checking reset link…</p> : linkError ? (
          <>
            <ErrorMessage message={linkError} />
            <button className="secondary-button" type="button" onClick={goBack}>Back to sign in</button>
          </>
        ) : <>
        <p id="password-requirements">{reset ? 'Use a passphrase of at least 15 characters.' : 'Use a passphrase of at least 15 characters to replace your temporary password.'}</p>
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
          <button className="secondary-button" type="button" disabled={submitting} onClick={goBack}>
            Back to sign in
          </button>
        </form>
        </>}
      </section>
    </main>
  )
}
