interface ErrorMessageProps {
  message?: string | null
  title?: string
  type?: 'error' | 'warning' | 'info'
  onClose?: () => void
  onRetry?: () => void
  retryLabel?: string
}

export default function ErrorMessage({
  message, title, type = 'error', onClose, onRetry, retryLabel = 'Retry',
}: ErrorMessageProps) {
  if (!message) return null

  // Error Handling Step 05 -> Render consistent, accessible feedback for the failed operation.
  return (
    <div className={`message ${type} error-message`}>
      <div role={type === 'error' ? 'alert' : 'status'} aria-atomic="true">
        {title && <strong>{title}</strong>}
        <p>{message}</p>
      </div>
      {(onRetry || onClose) && (
        <div className="error-message-actions">
          {onRetry && <button type="button" className="secondary-button" onClick={onRetry}>{retryLabel}</button>}
          {onClose && <button type="button" className="secondary-button" onClick={onClose}>Dismiss</button>}
        </div>
      )}
    </div>
  )
}
