import { useEffect, useId, useState } from 'react'
import type { FormEvent } from 'react'
import { listBaseRates, listCarrierServices, saveBaseRate } from '../api/rateConfigurations'
import type { BaseRateConfiguration, BaseRateConfigurationInput, CarrierRateCard, CarrierService } from '../api/rateConfigurations'
import { errorMessage } from '../utils/errorHandler'
import { currencyStep, rateMoney } from '../utils/rateDisplay'
import CarrierServiceForm from './CarrierServiceForm'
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
  const [serviceForm, setServiceForm] = useState<{ service?: CarrierService }>()
  const [expandedServices, setExpandedServices] = useState<Record<string, boolean>>({})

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

  function openForm(service: CarrierService, rate?: BaseRateConfiguration) {
    setError('')
    setSuccess('')
    setEditing(rate?.id)
    const currency = defaultCard?.currency ?? ''
    setForm(rate ? inputFrom(rate) : {
      serviceId: service.id, serviceName: service.name, zone: 'Default', currency, pricingType: 'linear',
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

  if (serviceForm) return <CarrierServiceForm carrierId={carrierId} service={serviceForm.service}
    onCancel={() => setServiceForm(undefined)} onSave={(service) => {
      setServiceForm(undefined)
      setSuccess(`${service.name} saved.`)
      reload()
    }} />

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

  return <section aria-labelledby="carrier-services-title">
    <div className="rate-dialog-toolbar">
      <h3 id="carrier-services-title">Carrier services{result && ` (${services.length})`}</h3>
      <button type="button" className="create-button" disabled={!result || busy} onClick={() => setServiceForm({})}>+ Add service</button>
    </div>
    <ErrorMessage message={error} onRetry={reload} />
    {success && <p role="status">{success}</p>}
    {!result && !error && <p role="status">Loading carrier rates…</p>}
    {result && !services.length && <p className="rate-dialog-muted">Add a carrier service to configure its rates.</p>}
    {result && <div className="rate-service-list">
      {services.map((service, index) => {
        const rates = result.data.filter(({ serviceId }) => serviceId === service.id)
        const isExpanded = expandedServices[service.id] ?? index === 0
        const bodyId = `${currencyOptionsId}-service-${service.id}`
        return <article className="rate-service-card" key={service.id}>
          <button type="button" className="rate-service-header" aria-expanded={isExpanded} aria-controls={bodyId}
            onClick={() => setExpandedServices((previous) => ({ ...previous, [service.id]: !isExpanded }))}>
            <span className="rate-service-label">
              <strong>{service.name}</strong>
              <span className="rate-dialog-muted">{service.code} · {rates.length} configured {rates.length === 1 ? 'rate' : 'rates'}</span>
            </span>
            <span className="rate-service-status" data-active={service.isActive}>{service.isActive ? 'Active' : 'Inactive'}</span>
          </button>
          <div className="rate-service-body" id={bodyId} hidden={!isExpanded}>
            {rates.map((rate) => <section className="rate-card" key={rate.id}
              aria-label={`${rate.zone} ${rate.shipmentType === 'INTERNATIONAL' ? 'international' : 'domestic'} rate`}>
              <div className="rate-card-heading">
                <div>
                  <strong>{rate.shipmentType === 'INTERNATIONAL' ? 'International' : 'Domestic'}</strong>
                  <p className="rate-dialog-muted">{rate.zone}{!rate.isActive && ' · Inactive'}</p>
                </div>
                <button type="button" className="secondary-button" disabled={busy} onClick={() => openForm(service, rate)}>Edit rate</button>
              </div>
              <dl className="rate-card-values">
                {rate.pricingType === 'slab' ? <div><dt>Weight slabs</dt><dd>{rate.slabs.length}</dd></div> : <>
                  <div><dt>Base price</dt><dd>{rateMoney(rate.basePrice ?? 0, rate.currency)}</dd></div>
                  <div><dt>Price per kg</dt><dd>{rateMoney(rate.pricePerKg ?? 0, rate.currency)}</dd></div>
                </>}
                <div><dt>Delivery</dt><dd>{rate.deliveryDays} {rate.deliveryDays === 1 ? 'day' : 'days'}</dd></div>
                <div><dt>Maximum weight</dt><dd>{rate.maximumWeightKg} kg</dd></div>
                <div><dt>Volumetric divisor</dt><dd>{rate.volumetricDivisor}</dd></div>
              </dl>
            </section>)}
            {rates.length === 0 && <p className="rate-dialog-muted">No rates configured.</p>}
            <div className="rate-service-actions">
              <button type="button" className="secondary-button" disabled={busy} onClick={() => openForm(service)}>+ Add rate</button>
              <button type="button" className="secondary-button" disabled={busy} onClick={() => setServiceForm({ service })}>Edit service</button>
            </div>
          </div>
        </article>
      })}
    </div>}
  </section>
}
