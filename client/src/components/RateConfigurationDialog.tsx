import ErrorMessage from './common/ErrorMessage'
import { errorMessage } from '../utils/errorHandler'
import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { toast } from 'react-toastify'
import { getSellers } from '../api/references'
import type { Carrier, Seller } from '../api/references'
import { getCarrierRateCard, listRateConfigurationHistory, listRateConfigurations, saveRateConfiguration } from '../api/rateConfigurations'
import type { CarrierRateCard, RateConfiguration, RateConfigurationInput } from '../api/rateConfigurations'

const initialForm: RateConfigurationInput = {
  sellerId: null, service: '', currency: 'USD', markupType: 'fixed',
  markup: 0, shippingCharge: 0, surcharge: 0, isActive: true,
}

const amounts = [
  { key: 'markup', label: 'Markup' },
  { key: 'shippingCharge', label: 'Additional shipping charge' },
  { key: 'surcharge', label: 'Surcharge' },
] as const

export default function RateConfigurationDialog({ carrier, onClose }: { carrier: Carrier; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const serviceOptionsId = useId()
  const [rateCard, setRateCard] = useState<CarrierRateCard>()
  const [rateCardError, setRateCardError] = useState('')
  const [sellers, setSellers] = useState<Seller[]>([])
  const [sellerError, setSellerError] = useState('')
  const [page, setPage] = useState(1)
  const [version, setVersion] = useState(0)
  const [result, setResult] = useState<Awaited<ReturnType<typeof listRateConfigurations>> | null>(null)
  const [listError, setListError] = useState('')
  const [form, setForm] = useState<RateConfigurationInput | null>(null)
  const [editing, setEditing] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [historyRule, setHistoryRule] = useState<RateConfiguration>()
  const [historyPage, setHistoryPage] = useState(1)
  const [history, setHistory] = useState<Awaited<ReturnType<typeof listRateConfigurationHistory>>>()
  const [historyError, setHistoryError] = useState('')

  useEffect(() => {
    if (!historyRule) return
    let active = true
    listRateConfigurationHistory(carrier.id, historyRule.id, historyPage).then((data) => {
      if (active) setHistory(data)
    }).catch((error: unknown) => {
      if (active) setHistoryError(errorMessage(error, 'Unable to load change history.'))
    })
    return () => { active = false }
  }, [carrier.id, historyRule, historyPage])

  function viewHistory(rule: RateConfiguration | undefined, page = 1) {
    setHistory(undefined)
    setHistoryError('')
    setHistoryRule(rule)
    setHistoryPage(page)
  }

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => { element?.close() }
  }, [])

  useEffect(() => {
    let current = true
    getCarrierRateCard(carrier.id).then((data) => {
      if (current) setRateCard(data)
    }).catch((error: unknown) => {
      if (current) setRateCardError(errorMessage(error, 'Unable to load the carrier rate card.'))
    })
    return () => { current = false }
  }, [carrier.id])

  useEffect(() => {
    let current = true
    getSellers().then((data) => {
      if (current) setSellers(data)
    }).catch((cause: unknown) => {
      if (current) setSellerError(errorMessage(cause, 'Unable to load seller assignments.'))
    })
    return () => { current = false }
  }, [])

  useEffect(() => {
    let current = true
    listRateConfigurations(carrier.id, page).then((data) => {
      if (current) setResult(data)
    }).catch((error: unknown) => {
      if (current) setListError(errorMessage(error, 'Unable to load pricing overrides.'))
    })
    return () => { current = false }
  }, [carrier.id, page, version])

  function goToPage(nextPage: number) {
    setResult(null)
    setListError('')
    setPage(nextPage)
  }

  function reloadList() {
    setResult(null)
    setListError('')
    setVersion((value) => value + 1)
  }

  function edit(rule?: RateConfiguration) {
    setEditing(rule?.id)
    setSaveError('')
    const { sellerId, service, currency, markupType, markup, shippingCharge, surcharge, isActive, revision } =
      rule ?? { ...initialForm, service: rateCard?.serviceName ?? carrier.serviceName ?? '', currency: rateCard?.currency ?? initialForm.currency }
    setForm({ sellerId, service, currency, markupType, markup, shippingCharge, surcharge, isActive, revision })
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!form || saving) return
    setSaving(true)
    setSaveError('')
    try {
      // Rate Configuration Step 01 -> Submit the admin's rule to the carrier configuration endpoint.
      await saveRateConfiguration(carrier.id, form, editing)
      toast.success('Rate configuration saved.')
      setForm(null)
      reloadList()
    } catch (error) {
      setSaveError(errorMessage(error, 'Unable to save the rate configuration.', true))
    } finally {
      setSaving(false)
    }
  }

  const assigned = sellers.filter((seller) => seller.carrierIds.includes(carrier.id))
  const currentSellerAssigned = assigned.some((seller) => seller.id === form?.sellerId)
  const loadingRateCard = !rateCard && !rateCardError

  return (
    <dialog className="rate-dialog" ref={dialog} aria-labelledby="rate-dialog-title" onCancel={(event) => {
      event.preventDefault()
      if (!saving) onClose()
    }}>
      <div className="rate-dialog-header">
        <h2 id="rate-dialog-title">{carrier.name} rate configuration</h2>
        <button type="button" className="secondary-button" onClick={onClose} disabled={saving}>Close</button>
      </div>
      {sellerError && <ErrorMessage message={sellerError} />}
      {!historyRule && (rateCard ? (
        <section className="carrier-rate-summary" aria-labelledby="carrier-rate-title">
          <div className="carrier-rate-heading">
            <h3 id="carrier-rate-title">{rateCard.serviceName}</h3>
            <span>Base rates in {rateCard.currency}</span>
          </div>
          <dl>
            <div><dt>Base price</dt><dd>{rateCard.basePrice.toFixed(2)}</dd></div>
            <div><dt>Price per kg</dt><dd>{rateCard.pricePerKg.toFixed(2)}</dd></div>
            <div><dt>Volumetric factor</dt><dd>{rateCard.volumetricFactor}</dd></div>
            <div><dt>Estimated delivery</dt><dd>{rateCard.deliveryDays} {rateCard.deliveryDays === 1 ? 'day' : 'days'}</dd></div>
            <div><dt>Maximum chargeable weight</dt><dd>{rateCard.maximumWeightKg} kg</dd></div>
          </dl>
          <datalist id={serviceOptionsId}><option value={rateCard.serviceName} /></datalist>
        </section>
      ) : rateCardError ? (
        <ErrorMessage title="Could not load the carrier rate card." message={rateCardError} />
      ) : <p className="message" role="status">Loading carrier rate card…</p>)}
      {historyRule ? (
        <section aria-label="Rate configuration history">
          <h3>{historyRule.service} change history</h3>
          {historyError ? <ErrorMessage message={historyError} />
            : !history ? <p className="message" role="status">Loading change history…</p>
            : history.data.length === 0 ? <p className="message">No changes on this page.</p>
            : <div className="table-scroll">
              <table>
                <thead><tr><th>Revision</th><th>Changed at</th><th>Administrator</th><th>Markup</th><th>Charges</th><th>Status</th></tr></thead>
                <tbody>{history.data.map(({ revision, changedAt, actor, after }) => (
                  <tr key={revision}>
                    <td>{revision}</td><td>{new Date(changedAt).toLocaleString()}</td><td>{actor}</td>
                    <td>{after.markupType === 'percentage' ? `${after.markup}%` : `${after.currency} ${after.markup.toFixed(2)}`}</td>
                    <td>{after.currency} {(after.shippingCharge + after.surcharge).toFixed(2)}</td>
                    <td>{after.isActive ? 'Active' : 'Inactive'}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>}
          <div className="form-actions">
            <button type="button" className="secondary-button" onClick={() => viewHistory(undefined)}>Back to configurations</button>
            <button type="button" className="secondary-button" disabled={historyPage <= 1} onClick={() => viewHistory(historyRule, historyPage - 1)}>Previous</button>
            <button type="button" className="secondary-button" disabled={(history?.data.length ?? 0) < 10} onClick={() => viewHistory(historyRule, historyPage + 1)}>Next</button>
          </div>
        </section>
      ) : form ? (
        <form className="create-form" onSubmit={save}>
          <h3>{editing ? 'Edit rate configuration' : 'Add rate configuration'}</h3>
          <fieldset className="rate-fieldset" disabled={saving}>
            <div className="form-grid">
              <label>Shipping service
                <input required maxLength={120} list={rateCard ? serviceOptionsId : undefined} value={form.service}
                  onChange={(event) => setForm({ ...form, service: event.target.value })} />
              </label>
              <label>Seller
                <select value={form.sellerId ?? ''} onChange={(event) => setForm({ ...form, sellerId: event.target.value || null })}>
                  <option value="">All assigned sellers</option>
                  {form.sellerId && !currentSellerAssigned && <option value={form.sellerId}>Seller {form.sellerId}</option>}
                  {assigned.map((seller) => <option key={seller.id} value={seller.id}>{seller.name}</option>)}
                </select>
              </label>
              <label>Currency
                <input required pattern="[A-Z]{3}" maxLength={3} value={form.currency}
                  onChange={(event) => setForm({ ...form, currency: event.target.value.toUpperCase() })} />
              </label>
              <label>Markup type
                <select value={form.markupType} onChange={(event) => setForm({ ...form, markupType: event.target.value === 'percentage' ? 'percentage' : 'fixed' })}>
                  <option value="fixed">Fixed amount</option>
                  <option value="percentage">Percentage</option>
                </select>
              </label>
              {amounts.map(({ key, label }) => {
                const percentage = key === 'markup' && form.markupType === 'percentage'
                const value = form[key]
                return <label key={key}>{label} ({percentage ? '%' : form.currency})
                  <input required type="number" min="0" max={percentage ? 1000 : 1000000} step="0.01"
                    value={Number.isNaN(value) ? '' : value}
                    onChange={(event) => setForm({ ...form, [key]: event.target.valueAsNumber })} />
                </label>
              })}
              <label>Status
                <select value={form.isActive ? 'active' : 'inactive'} onChange={(event) => setForm({ ...form, isActive: event.target.value === 'active' })}>
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                </select>
              </label>
            </div>
          </fieldset>
          {saveError && <ErrorMessage message={saveError} />}
          <div className="form-actions">
            <button className="secondary-button" type="button" disabled={saving} onClick={() => setForm(null)}>Cancel</button>
            <button className="create-button" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save configuration'}</button>
          </div>
        </form>
      ) : (
        <section aria-labelledby="rate-overrides-title">
          <div className="rate-dialog-header">
            <h3 id="rate-overrides-title">Pricing overrides</h3>
            <button type="button" className="create-button" disabled={loadingRateCard} onClick={() => edit()}>Add configuration</button>
          </div>
          {listError ? <ErrorMessage message={listError} onRetry={reloadList} />
            : !result ? <p className="message" role="status">Loading configurations…</p>
            : result.data.length === 0 ? <p className="message">No pricing overrides configured.</p>
            : <div className="table-scroll">
              <table>
                <thead>
                  <tr><th>Service</th><th>Seller</th><th>Markup</th><th>Shipping charge</th><th>Surcharge</th><th>Status</th><th>Actions</th></tr>
                </thead>
                <tbody>{result.data.map((rule) => (
                  <tr key={rule.id}>
                    <td>{rule.service}</td>
                    <td>{rule.sellerId ? sellers.find(({ id }) => id === rule.sellerId)?.name ?? rule.sellerId : 'All assigned sellers'}</td>
                    <td>{rule.markupType === 'percentage' ? `${rule.markup}%` : `${rule.currency} ${rule.markup.toFixed(2)}`}</td>
                    <td>{rule.currency} {rule.shippingCharge.toFixed(2)}</td>
                    <td>{rule.currency} {rule.surcharge.toFixed(2)}</td>
                    <td>{rule.isActive ? 'Active' : 'Inactive'}</td>
                    <td><div className="reference-actions">
                      <button type="button" className="secondary-button" onClick={() => edit(rule)}>Edit</button>
                      <button type="button" className="secondary-button" onClick={() => viewHistory(rule)}>History</button>
                    </div></td>
                  </tr>
                ))}</tbody>
              </table>
            </div>}
          {result && result.pagination.totalPages > 1 && <nav className="pagination" aria-label="Rate configuration pages">
            <button type="button" disabled={page === 1} onClick={() => goToPage(page - 1)}>Previous</button>
            <span>Page {page} of {result.pagination.totalPages}</span>
            <button type="button" disabled={page >= result.pagination.totalPages} onClick={() => goToPage(page + 1)}>Next</button>
          </nav>}
        </section>
      )}
    </dialog>
  )
}
