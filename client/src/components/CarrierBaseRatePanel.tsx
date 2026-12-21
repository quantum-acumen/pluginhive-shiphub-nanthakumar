import { useEffect, useId, useState } from 'react'
import type { FormEvent } from 'react'
import { getBaseRateHistory, listBaseRates, listCarrierServices, saveBaseRate, setBaseRateStatus } from '../api/rateConfigurations'
import type { BaseRateConfiguration, BaseRateConfigurationInput, CarrierRateCard, CarrierService } from '../api/rateConfigurations'
import { errorMessage } from '../utils/errorHandler'
import { currencyStep, rateMoney } from '../utils/rateDisplay'
import ErrorMessage from './common/ErrorMessage'

const chargeFields = [
  ['surcharge', 'Shipping surcharge'],
  ['customsProcessingFee', 'Customs processing fee'],
  ['estimatedDutiesAndTaxes', 'Estimated duties and taxes (separate from shipping)'],
] as const

const today = () => new Date().toISOString().slice(0, 10)

function inputFrom(rate: BaseRateConfiguration): BaseRateConfigurationInput {
  const { id: _id, createdBy: _createdBy, updatedBy: _updatedBy, createdAt: _createdAt, updatedAt: _updatedAt, ...input } = rate
  return input
}

export default function CarrierBaseRatePanel({ carrierId, defaultCard }: {
  carrierId: string
  defaultCard?: CarrierRateCard
}) {
  const currencyOptionsId = useId()
  const [services, setServices] = useState<CarrierService[]>([])
  const [result, setResult] = useState<Awaited<ReturnType<typeof listBaseRates>>>()
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [busy, setBusy] = useState(false)
  const [form, setForm] = useState<BaseRateConfigurationInput>()
  const [editing, setEditing] = useState<string>()
  const [historyRate, setHistoryRate] = useState<BaseRateConfiguration>()
  const [historyPage, setHistoryPage] = useState(1)
  const [history, setHistory] = useState<Awaited<ReturnType<typeof getBaseRateHistory>>>()

  useEffect(() => {
    let current = true
    Promise.all([listBaseRates(carrierId), listCarrierServices(carrierId)]).then(([data, options]) => {
      if (current) {
        setResult(data)
        setServices(options)
      }
    }).catch((cause: unknown) => {
      if (current) setError(errorMessage(cause, 'Unable to load carrier base rates.'))
    })
    return () => { current = false }
  }, [carrierId, revision])

  useEffect(() => {
    if (!historyRate) return
    let current = true
    getBaseRateHistory(carrierId, historyRate.id, historyPage).then((data) => {
      if (current) setHistory(data)
    }).catch((cause: unknown) => {
      if (current) setError(errorMessage(cause, 'Unable to load rate history.'))
    })
    return () => { current = false }
  }, [carrierId, historyRate, historyPage])

  function openForm(rate?: BaseRateConfiguration) {
    setError('')
    setSuccess('')
    setEditing(rate?.id)
    const currency = defaultCard?.currency ?? ''
    const service = services.find(({ isActive }) => isActive) ?? services[0]
    setForm(rate ? inputFrom(rate) : {
      serviceId: service?.id ?? '', serviceName: service?.name ?? '', zone: 'Default', currency, pricingType: 'linear',
      basePrice: defaultCard?.basePrice ?? 0, pricePerKg: defaultCard?.pricePerKg ?? 0, slabs: [],
      minimumWeightKg: 0, maximumWeightKg: defaultCard?.maximumWeightKg ?? 500, volumetricDivisor: 5000,
      roundingIncrementKg: 0.001, maximumDimensions: { lengthCm: 300, widthCm: 300, heightCm: 300 },
      origins: [], destinations: [], productCategories: [], deliveryDays: defaultCard?.deliveryDays ?? 1,
      effectiveStart: today(), effectiveEnd: null, isActive: true,
    })
  }

  function reload() {
    setResult(undefined)
    setError('')
    setRevision((value) => value + 1)
  }

  function update(values: Partial<BaseRateConfigurationInput>) {
    if (form) setForm({ ...form, ...values })
  }

  function viewHistory(rate?: BaseRateConfiguration, page = 1) {
    setError('')
    setHistory(undefined)
    setHistoryRate(rate)
    setHistoryPage(page)
  }

  // Rate Configuration Step 01 -> Save the shipment type, shipping zone and charges to the carrier configuration endpoint.
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!form || busy) return
    setBusy(true)
    setError('')
    try {
      await saveBaseRate(carrierId, form, editing)
      setForm(undefined)
      setSuccess('Carrier rate saved.')
      reload()
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to save the carrier rate.'))
    } finally {
      setBusy(false)
    }
  }

  async function toggle(rate: BaseRateConfiguration) {
    if (busy) return
    setError('')
    setSuccess('')
    setBusy(true)
    try {
      await setBaseRateStatus(carrierId, rate)
      setSuccess(rate.isActive ? 'Carrier rate deactivated.' : 'Carrier rate activated.')
      reload()
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to change rate status.'))
    } finally {
      setBusy(false)
    }
  }

  if (form) return (
    <form className="create-form carrier-rate-form" onSubmit={submit}>
      <h3>{editing ? 'Edit carrier rate' : 'Add carrier rate'}</h3>
      <fieldset className="rate-fieldset" disabled={busy}>
        <div className="form-grid">
          <label>Shipment type
            <select value={form.shipmentType ?? 'DOMESTIC'} onChange={(event) =>
              update({ shipmentType: event.target.value === 'INTERNATIONAL' ? 'INTERNATIONAL' : 'DOMESTIC' })}>
              <option value="DOMESTIC">Domestic</option><option value="INTERNATIONAL">International</option>
            </select>
          </label>
          <label>Shipping zone <input required maxLength={120} value={form.zone} onChange={(event) => update({ zone: event.target.value })} /></label>
          {([['originCountries', 'Origin country codes'], ['destinationCountries', 'Destination country codes'],
            ['origins', 'Origin cities'], ['destinations', 'Destination cities'], ['productCategories', 'Product categories']] as const)
            .map(([key, label]) => <label key={key}>{label} (comma-separated)
              <input value={(form[key] ?? []).join(',')} onChange={(event) => update({ [key]: event.target.value.split(',') })} />
            </label>)}
          <label>Service
            <select required value={form.serviceId} onChange={(event) => {
              const service = services.find(({ id }) => id === event.target.value)
              if (service) update({ serviceId: service.id, serviceName: service.name })
            }}>
              {services.map(({ id, name, isActive }) =>
                <option key={id} value={id}>{name}{isActive ? '' : ' (inactive)'}</option>)}
            </select>
          </label>
          <label>Currency <input required readOnly={form.pricingType === 'slab'} list={currencyOptionsId} maxLength={3} value={form.currency}
            onChange={(event) => update({ currency: event.target.value.toUpperCase() })} />
            <datalist id={currencyOptionsId}>{result?.currencies.map((currency) => <option key={currency} value={currency} />)}</datalist>
          </label>
          <label>Effective from (UTC) <input required type="date" value={form.effectiveStart}
            onChange={(event) => update({ effectiveStart: event.target.value })} /></label>
          <label>Effective until (UTC) <input type="date" min={form.effectiveStart} value={form.effectiveEnd ?? ''}
            onChange={(event) => update({ effectiveEnd: event.target.value || null })} /></label>
          {chargeFields.filter(([key]) => key === 'surcharge' || form.shipmentType === 'INTERNATIONAL')
            .map(([key, label]) => <label key={key}>{label}
              <input type="number" min={0} step={currencyStep(form.currency)} value={form[key] ?? ''}
                onChange={(event) => update({ [key]: event.target.value === '' ? undefined : event.target.valueAsNumber })} />
            </label>)}
          <label>Status <select value={form.isActive ? 'active' : 'inactive'} onChange={(event) => update({ isActive: event.target.value === 'active' })}>
            <option value="active">Active</option><option value="inactive">Inactive</option>
          </select></label>
          {form.pricingType === 'linear' && <>
            <label>Base price<input required type="number" min={0} step={currencyStep(form.currency)}
              value={Number.isNaN(form.basePrice) ? '' : (form.basePrice ?? '')} onChange={(event) => update({ basePrice: event.target.valueAsNumber })} /></label>
            <label>Price per kg<input required type="number" min={0} step={currencyStep(form.currency)}
              value={Number.isNaN(form.pricePerKg) ? '' : (form.pricePerKg ?? '')} onChange={(event) => update({ pricePerKg: event.target.valueAsNumber })} /></label>
          </>}
          <label>Maximum weight (kg)
            <input required type="number" min={Math.max(form.minimumWeightKg, form.roundingIncrementKg, ...form.slabs.map((slab) => slab.toKg))} max={500} step={0.001}
              value={Number.isNaN(form.maximumWeightKg) ? '' : form.maximumWeightKg}
              onChange={(event) => update({ maximumWeightKg: event.target.valueAsNumber })} />
          </label>
          <label>Estimated delivery days
            <input required type="number" min={1} max={365} step={1}
              value={Number.isNaN(form.deliveryDays) ? '' : form.deliveryDays}
              onChange={(event) => update({ deliveryDays: event.target.valueAsNumber })} />
          </label>
        </div>
        {form.pricingType === 'slab' && <p>This rate uses its saved weight slab prices.</p>}
      </fieldset>
      <ErrorMessage message={error} />
      <div className="form-actions">
        <button type="button" className="secondary-button" disabled={busy} onClick={() => { setForm(undefined); setError('') }}>Cancel</button>
        <button type="submit" className="create-button" disabled={busy}>{busy ? 'Working…' : 'Save configuration'}</button>
      </div>
    </form>
  )

  if (historyRate) return <section aria-label="Carrier rate history">
    <h3>{historyRate.serviceName} rate history</h3>
    <ErrorMessage message={error} />
    {!history && !error && <p role="status">Loading rate history…</p>}
    {!!history && <div className="table-scroll"><table>
      <thead><tr><th>Revision</th><th>Changed</th><th>Administrator</th><th>Service and zone</th><th>Pricing</th><th>Status</th></tr></thead>
      <tbody>{history.data.map(({ revision, changedAt, actor, after }) => <tr key={revision}>
        <td>{revision}</td><td>{new Date(changedAt).toLocaleString()}</td><td>{actor}</td>
        <td>{after.serviceName} · {after.zone}</td>
        <td>{after.pricingType === 'slab'
          ? after.slabs.map(({ fromKg, toKg, price }) => `(${fromKg}, ${toKg}] kg · ${rateMoney(price, after.currency)}`).join(' / ')
          : `${rateMoney(after.basePrice ?? 0, after.currency)} + ${rateMoney(after.pricePerKg ?? 0, after.currency)}/kg`}</td>
        <td>{after.isActive ? 'Active' : 'Inactive'}</td>
      </tr>)}</tbody>
    </table></div>}
    <div className="form-actions">
      <button type="button" className="secondary-button" onClick={() => viewHistory()}>Back to carrier rates</button>
      <button type="button" className="secondary-button" disabled={historyPage === 1} onClick={() => viewHistory(historyRate, historyPage - 1)}>Previous</button>
      <button type="button" className="secondary-button" disabled={(history?.data.length ?? 0) < 10} onClick={() => viewHistory(historyRate, historyPage + 1)}>Next</button>
    </div>
  </section>

  return <section aria-label="Carrier base rates">
    <div className="rate-dialog-header">
      <h3>Carrier base rates</h3>
      <button type="button" className="create-button" disabled={!result || !services.length || busy} onClick={() => openForm()}>Add configuration</button>
    </div>
    <ErrorMessage message={error} onRetry={reload} />
    {success && <p role="status">{success}</p>}
    {!result && !error && <p role="status">Loading carrier rates…</p>}
    {result && !services.length && <p className="message">Add a service in Edit carrier before configuring a rate.</p>}
    {result?.data.length === 0 && <p className="message">No carrier rates saved yet.</p>}
    {!!result?.data.length && <div className="table-scroll"><table>
      <thead><tr><th>Service</th><th>Shipment type</th><th>Zone</th><th>Currency</th><th>Pricing</th><th>Effective dates (UTC)</th><th>Status</th><th>Actions</th></tr></thead>
      <tbody>{result.data.map((rate) => <tr key={rate.id}>
        <td>{rate.serviceName}</td><td>{rate.shipmentType === 'INTERNATIONAL' ? 'International' : 'Domestic'}</td><td>{rate.zone}</td><td>{rate.currency}</td>
        <td>{rate.pricingType === 'slab' ? `${rate.slabs.length} slabs` : 'Base + per kg'}</td>
        <td>{rate.effectiveStart} to {rate.effectiveEnd ?? 'open'}</td><td>{rate.isActive ? 'Active' : 'Inactive'}</td>
        <td><div className="reference-actions">
          <button type="button" className="secondary-button" disabled={busy} onClick={() => openForm(rate)}>Edit configuration</button>
          <button type="button" className="secondary-button" disabled={busy} onClick={() => viewHistory(rate)}>Rate history</button>
          <button type="button" className="secondary-button" disabled={busy} onClick={() => void toggle(rate)}>{rate.isActive ? 'Deactivate' : 'Activate'}</button>
        </div></td>
      </tr>)}</tbody>
    </table></div>}
  </section>
}
