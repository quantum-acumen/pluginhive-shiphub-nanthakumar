import type { ComponentPropsWithoutRef } from 'react'
import editIcon from '../../assets/edit.png'
import deleteIcon from '../../assets/delete.png'
import reactivateIcon from '../../assets/reactive.png'

const icons = { pencil: editIcon, trash: deleteIcon, reactivate: reactivateIcon }

type IconButtonProps = Omit<ComponentPropsWithoutRef<'button'>, 'children' | 'type' | 'title' | 'aria-label'> & {
  icon: keyof typeof icons
  label: string
  showLabel?: boolean
}

export default function IconButton({ icon, label, showLabel = false, className = '', ...props }: IconButtonProps) {
  return <button {...props} type="button" className={`secondary-button icon-button ${showLabel ? 'icon-button-labeled' : ''} ${icon === 'trash' ? 'danger-button' : ''} ${className}`}
    title={label} aria-label={label}>
    <img src={icons[icon]} alt="" width={18} height={18} />
    {showLabel && label}
  </button>
}
