import { useId, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import ErrorMessage from './ErrorMessage'
import Modal from './Modal'

interface FormModalProps {
  title: string
  submitLabel: string
  size?: 'wide'
  error?: string | null
  invalidMessage?: string
  dirty?: boolean
  onClose: () => void
  onSubmit: () => Promise<void>
  children: ReactNode
}

export default function FormModal({ title, submitLabel, size, error, dirty, onClose, onSubmit, children,
  invalidMessage = 'Check the required fields before submitting.',
}: FormModalProps) {
  const titleId = useId()
  const inFlight = useRef(false)
  const changed = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const [invalid, setInvalid] = useState(false)

  function requestClose() {
    if (inFlight.current) return
    if ((dirty || changed.current) && !window.confirm('Discard your unsaved changes?')) return
    onClose()
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (inFlight.current) return
    inFlight.current = true
    setSubmitting(true)
    setInvalid(false)
    try {
      await onSubmit()
    } finally {
      inFlight.current = false
      setSubmitting(false)
    }
  }

  return <Modal className={size === 'wide' ? 'creation-dialog creation-dialog-wide' : 'creation-dialog'}
    titleId={titleId} onClose={requestClose}>
    <form className="creation-dialog-form" onSubmit={submit} onInvalid={() => setInvalid(true)}
      onChange={() => { changed.current = true; setInvalid(false) }}>
      <header className="creation-dialog-header">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="secondary-button creation-dialog-close" aria-label="Close"
          disabled={submitting} onClick={requestClose}>
          <svg aria-hidden="true" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7">
            <path d="m5 5 10 10M15 5 5 15" />
          </svg>
        </button>
      </header>
      <div className="creation-dialog-body">
        <fieldset className="creation-dialog-fields" disabled={submitting}>{children}</fieldset>
      </div>
      <footer className="creation-dialog-footer">
        <ErrorMessage message={submitting ? null : invalid ? invalidMessage : error} />
        <div className="form-actions">
          <button className="secondary-button" type="button" disabled={submitting} onClick={requestClose}>Cancel</button>
          <button className="create-button" type="submit" disabled={submitting}>
            {submitting ? 'Creating…' : submitLabel}
          </button>
        </div>
      </footer>
    </form>
  </Modal>
}
