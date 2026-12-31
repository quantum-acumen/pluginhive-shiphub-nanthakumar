import IconButton from './common/IconButton'
import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { listCarrierServices, saveCarrierService } from '../api/rateConfigurations'
import type { CarrierService } from '../api/rateConfigurations'
import { errorMessage } from '../utils/errorHandler'
import ErrorMessage from './common/ErrorMessage'

const emptyService = { code: '', name: '' }

export default function CarrierServicesPanel({ carrierId, carrierName, onChange, onClose }: {
  carrierId: string
  carrierName: string
  onChange: () => void
  onClose?: () => void
}) {
  const [services, setServices] = useState<CarrierService[]>()
  const [editing, setEditing] = useState<string>()
  const [form, setForm] = useState(emptyService)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let current = true
    listCarrierServices(carrierId).then((data) => {
      if (current) setServices(data)
    }).catch((cause: unknown) => {
      if (current) setError(errorMessage(cause, 'Unable to load carrier services.'))
    })
    return () => { current = false }
  }, [carrierId])

  function reset() {
    setEditing(undefined)
    setForm(emptyService)
  }

  async function persist(input: Partial<Omit<CarrierService, 'id'>>, id?: string) {
    setBusy(true)
    setError('')
    try {
      const updated = await saveCarrierService(carrierId, input, id)
      setServices((current) => (current ?? []).filter((service) => service.id !== updated.id)
        .concat(updated).sort((a, b) => a.name.localeCompare(b.name)))
      if (id === editing) reset()
      onChange()
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to save the carrier service.'))
    } finally {
      setBusy(false)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const input = { name: form.name.trim() }
    const original = services?.find((service) => service.id === editing)
    const code = form.code.trim()
    void persist(code === original?.code ? input : { ...input, code: code.toLowerCase() }, editing)
  }

  return <section className="create-form" aria-label="Carrier services">
    <div className="rate-service-actions">
      <h3>Carrier services for {carrierName}</h3>
      {onClose && <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>Done</button>}
    </div>
    <ErrorMessage message={error} />
    {services?.length === 0 && <p>No services saved yet.</p>}
    {!!services?.length && <ul>
      {services.map((service) => <li key={service.id}>
        {service.name} ({service.code}) · {service.isActive ? 'Active' : 'Inactive'}{' '}
        <IconButton icon="pencil" label={`Edit ${service.name}`} disabled={busy} onClick={() => {
          setEditing(service.id)
          setForm({ code: service.code, name: service.name })
        }} />{' '}
        {service.isActive ? (
          <IconButton icon="trash" label={`Deactivate ${service.name}`} disabled={busy}
            onClick={() => void persist({ isActive: false }, service.id)} />
        ) : (
          <IconButton icon="reactivate" label={`Activate ${service.name}`} disabled={busy}
            onClick={() => void persist({ isActive: true }, service.id)} />
        )}
      </li>)}
    </ul>}
    <form onSubmit={submit}>
      <div className="form-grid">
        <label>Service name
          <input required maxLength={120} value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />
        </label>
        <label>Service code
          <input required maxLength={120} value={form.code} onChange={(event) => setForm({ ...form, code: event.target.value })} />
        </label>
      </div>
      <div className="form-actions">
        {editing && <button type="button" className="secondary-button" onClick={reset}>Cancel</button>}
        <button type="submit" className="create-button" disabled={busy || !services}>
          {editing ? 'Save service' : 'Add service'}
        </button>
      </div>
    </form>
  </section>
}
