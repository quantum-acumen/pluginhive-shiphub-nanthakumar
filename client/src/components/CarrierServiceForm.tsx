import { useState } from 'react'
import type { FormEvent } from 'react'
import { saveCarrierService } from '../api/rateConfigurations'
import type { CarrierService } from '../api/rateConfigurations'
import { errorMessage } from '../utils/errorHandler'
import ErrorMessage from './common/ErrorMessage'

export default function CarrierServiceForm({ carrierId, service, onCancel, onSave }: {
  carrierId: string
  service?: CarrierService
  onCancel: () => void
  onSave: (service: CarrierService) => void
}) {
  const [name, setName] = useState(service?.name ?? '')
  const [code, setCode] = useState(service?.code ?? '')
  const [isActive, setIsActive] = useState(service?.isActive ?? true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const input = { name: name.trim(), isActive, code: code.trim() === service?.code ? undefined : code.trim().toLowerCase() }
      onSave(await saveCarrierService(carrierId, input, service?.id))
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to save the carrier service.'))
    } finally {
      setBusy(false)
    }
  }

  return <form className="create-form carrier-rate-form" onSubmit={submit}>
    <h3>{service ? 'Edit carrier service' : 'Add carrier service'}</h3>
    <fieldset className="rate-fieldset" disabled={busy}>
      <div className="form-grid">
        <label>Service name <input required maxLength={120} value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label>Service code <input required maxLength={120} value={code} onChange={(event) => setCode(event.target.value)} /></label>
        <label>Status <select value={isActive ? 'active' : 'inactive'} onChange={(event) => setIsActive(event.target.value === 'active')}>
          <option value="active">Active</option><option value="inactive">Inactive</option>
        </select></label>
      </div>
    </fieldset>
    <ErrorMessage message={error} />
    <div className="form-actions">
      <button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>Cancel</button>
      <button type="submit" className="create-button" disabled={busy}>{busy ? 'Saving…' : 'Save service'}</button>
    </div>
  </form>
}
