import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'

export default function Modal({ open = true, titleId, onClose, children }: {
  open?: boolean
  titleId: string
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    if (open && !dialog?.open) dialog?.showModal()
    return () => { if (dialog?.open) dialog.close() }
  }, [open])

  return <dialog className="rate-dialog" ref={ref} aria-labelledby={titleId} onCancel={(event) => {
    event.preventDefault()
    onClose()
  }}>{children}</dialog>
}
