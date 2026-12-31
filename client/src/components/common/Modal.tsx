import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'

export default function Modal({ open = true, className = 'rate-dialog', titleId, onClose, children }: {
  open?: boolean
  className?: string
  titleId: string
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    if (!open || !dialog) return
    // Keep the opener available when React removes the dialog before native focus restoration.
    const opener = document.activeElement
    if (!dialog.open) dialog.showModal()
    return () => {
      if (dialog.open) dialog.close()
      if (document.activeElement === document.body && opener instanceof HTMLElement && opener.isConnected) {
        opener.focus({ preventScroll: true })
      }
    }
  }, [open])

  return <dialog className={className} ref={ref} aria-labelledby={titleId} onCancel={(event) => {
    event.preventDefault()
    onClose()
  }}>{children}</dialog>
}
