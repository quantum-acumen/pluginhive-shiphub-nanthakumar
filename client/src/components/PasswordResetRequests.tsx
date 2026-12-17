import { useCallback, useState } from 'react'
import type { FormEvent } from 'react'
import { listPasswordResets, reviewPasswordReset } from '../api/auth'
import type { ResetRequest, ResetStatus } from '../api/auth'
import { useReferencePage } from '../hooks/useReferencePage'
import { errorMessage } from '../utils/errorHandler'
import { ReferencePagination } from './ReferencePagination'
import ErrorMessage from './common/ErrorMessage'

const resetStatuses: ResetStatus[] = ['Pending', 'Approved', 'Rejected', 'Expired', 'Completed']

export default function PasswordResetRequests() {
  const [status, setStatus] = useState<ResetStatus>('Pending')
  const fetchPage = useCallback((page: number) => listPasswordResets(page, status), [status])
  const directory = useReferencePage(fetchPage)
  const [selection, setSelection] = useState<{ item: ResetRequest; decision: 'approve' | 'reject' | 'resend' }>()
  const [verified, setVerified] = useState(false)
  const [reason, setReason] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState<{ message: string; type: 'warning' | 'info' }>()

  function select(item: ResetRequest, decision: 'approve' | 'reject' | 'resend') {
    setSelection({ item, decision })
    setVerified(false)
    setReason('')
    setError('')
    setFeedback(undefined)
  }

  async function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selection || submitting) return
    const { decision, item } = selection
    setError('')
    if (decision === 'approve' && !verified) {
      setError('Confirm that you verified the seller before approval.')
      return
    }
    if (decision === 'reject' && !reason.trim()) {
      setError('Enter a reason for rejecting this request.')
      return
    }
    setSubmitting(true)
    try {
      const result = await reviewPasswordReset(item.id, decision === 'approve'
        ? { decision, verified: true }
        : decision === 'reject' ? { decision, reason: reason.trim() } : { decision })
      setSelection(undefined)
      setFeedback(result.delivery === 'Failed'
        ? { type: 'warning', message: 'The decision was saved, but email delivery failed. Open the request by status to resend the email.' }
        : { type: 'info', message: decision === 'resend' ? 'Email sent.' : 'Password reset review saved.' })
      directory.refresh()
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to review the password reset request.'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <section className="create-form" aria-labelledby="password-reset-requests-heading">
      <h2 id="password-reset-requests-heading">Password reset requests</h2>
      <div className="form-grid">
        <label>Request status
          <select value={status} disabled={submitting} onChange={(event) => {
            const nextStatus = resetStatuses.find((item) => item === event.target.value)
            if (!nextStatus) return
            setSelection(undefined)
            setFeedback(undefined)
            setError('')
            directory.refresh(true)
            setStatus(nextStatus)
          }}>
            {resetStatuses.map((item) => <option key={item}>{item}</option>)}
          </select>
        </label>
      </div>
      <div className="form-actions">
        <button className="secondary-button" type="button" disabled={submitting} onClick={() => directory.refresh()}>Refresh requests</button>
      </div>
      <ErrorMessage message={directory.error} onRetry={() => directory.refresh()} />
      {feedback && <ErrorMessage {...feedback} onClose={() => setFeedback(undefined)} />}
      {directory.loading && <p role="status">Loading reset requests…</p>}
      {directory.result?.data.length === 0 && <p>No password reset requests with this status.</p>}
      {Boolean(directory.result?.data.length) && (
        <div className="table-scroll">
          <table>
            <thead><tr><th>Seller</th><th>Requested</th><th>Email delivery</th><th>Actions</th></tr></thead>
            <tbody>
              {directory.result?.data.map((item) => (
                <tr key={item.id}>
                  <td>{item.name}<span className="reference-secondary">{item.email}</span></td>
                  <td>{new Date(item.requestedAt).toLocaleString()}</td>
                  <td>{item.delivery ?? '—'}</td>
                  <td>
                    <div className="reference-actions">
                      {item.status === 'Pending' && <>
                        <button className="secondary-button" type="button" disabled={submitting} onClick={() => select(item, 'approve')}>Approve</button>
                        <button className="secondary-button" type="button" disabled={submitting} onClick={() => select(item, 'reject')}>Reject</button>
                      </>}
                      {(item.status === 'Approved' || item.status === 'Rejected') && (
                        <button className="secondary-button" type="button" disabled={submitting} onClick={() => select(item, 'resend')}>Resend email</button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ReferencePagination pagination={directory.result?.pagination} onChange={directory.changePage} label="Password reset request pages" />
      {selection && (
        <form onSubmit={review}>
          <h3>{selection.decision === 'resend' ? 'Resend email' : selection.decision === 'approve' ? 'Approve request' : 'Reject request'}</h3>
          <p>{selection.item.name} ({selection.item.email})</p>
          <fieldset className="rate-fieldset" disabled={submitting}>
            {selection.decision === 'approve' && (
              <label><input type="checkbox" checked={verified} onChange={(event) => setVerified(event.target.checked)} /> I verified the seller’s identity</label>
            )}
            {selection.decision === 'reject' && (
              <div className="form-grid">
                <label>Rejection reason<input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} /></label>
              </div>
            )}
            <ErrorMessage message={error} />
            <div className="form-actions">
              <button className="secondary-button" type="button" onClick={() => setSelection(undefined)}>Cancel</button>
              <button className="create-button" type="submit">{submitting ? 'Saving…' : 'Confirm'}</button>
            </div>
          </fieldset>
        </form>
      )}
    </section>
  )
}
