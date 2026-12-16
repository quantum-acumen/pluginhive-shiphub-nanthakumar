import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { toast } from 'react-toastify'
import { getSellers } from '../api/references'
import type { Carrier, Seller } from '../api/references'
import { listRateConfigurationHistory, listRateConfigurations, saveRateConfiguration } from '../api/rateConfigurations'
import type { RateConfiguration, RateConfigurationInput } from '../api/rateConfigurations'

const emptyFilters = { sellerId: '', service: '', status: '', markupType: '', sort: '' }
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
  const [sellers, setSellers] = useState<Seller[]>([])
  const [sellerError, setSellerError] = useState('')
  const [filters, setFilters] = useState(emptyFilters)
  const [query, setQuery] = useState({ filters: emptyFilters, page: 1 })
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
    }).catch((error: Error) => {
      if (active) setHistoryError(error.message)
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
    getSellers().then((data) => {
      if (current) setSellers(data)
    }).catch(() => {
      if (current) setSellerError('Seller assignments could not be loaded. You can still configure rates for all assigned sellers.')
    })
    return () => { current = false }
  }, [])

  useEffect(() => {
    let current = true
    listRateConfigurations(carrier.id, query.filters, query.page).then((data) => {
      if (current) setResult(data)
    }).catch((error: Error) => {
      if (current) setListError(error.message)
    })
    return () => { current = false }
  }, [carrier.id, query, version])

  function load(nextFilters: typeof emptyFilters, page = 1) {
    setResult(null)
    setListError('')
    setQuery({ filters: nextFilters, page })
  }

  function edit(rule?: RateConfiguration) {
    setEditing(rule?.id)
    setSaveError('')
    const { sellerId, service, currency, markupType, markup, shippingCharge, surcharge, isActive, revision } =
      rule ?? { ...initialForm, service: carrier.serviceName ?? '' }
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
      setResult(null)
      setListError('')
      setVersion((value) => value + 1)
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Unable to save the rate configuration.')
    } finally {
      setSaving(false)
    }
  }

  const assigned = sellers.filter((seller) => seller.carrierIds.includes(carrier.id))
  const currentSellerAssigned = assigned.some((seller) => seller.id === form?.sellerId)

  return (
    <dialog className="rate-dialog" ref={dialog} aria-labelledby="rate-dialog-title" onCancel={(event) => {
      event.preventDefault()
      if (!saving) onClose()
    }}>
      <div className="rate-dialog-header">
        <h2 id="rate-dialog-title">{carrier.name} rate configuration</h2>
        <button type="button" className="secondary-button" onClick={onClose} disabled={saving}>Close</button>
      </div>
      {sellerError && <p className="message error" role="alert">{sellerError}</p>}
      {historyRule ? (
        <section aria-label="Rate configuration history">
          <h3>{historyRule.service} change history</h3>
          {historyError ? <p className="message error" role="alert">{historyError}</p>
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
                <input required maxLength={120} value={form.service} onChange={(event) => setForm({ ...form, service: event.target.value })} />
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
          {saveError && <p className="message error" role="alert">{saveError}</p>}
          <div className="form-actions">
            <button className="secondary-button" type="button" disabled={saving} onClick={() => setForm(null)}>Cancel</button>
            <button className="create-button" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save configuration'}</button>
          </div>
        </form>
      ) : (
        <>
          <form className="create-form" onSubmit={(event) => { event.preventDefault(); load(filters) }}>
            <div className="form-grid">
              <label>Shipping service
                <input maxLength={120} value={filters.service} onChange={(event) => setFilters({ ...filters, service: event.target.value })} />
              </label>
              <label>Seller
                <select value={filters.sellerId} onChange={(event) => setFilters({ ...filters, sellerId: event.target.value })}>
                  <option value="">Any seller scope</option>
                  <option value="default">All assigned sellers</option>
                  {sellers.map((seller) => <option key={seller.id} value={seller.id}>{seller.name}</option>)}
                </select>
              </label>
              <label>Status
                <select value={filters.status} onChange={(event) => setFilters({ ...filters, status: event.target.value })}>
                  <option value="">Any status</option><option value="active">Active</option><option value="inactive">Inactive</option>
                </select>
              </label>
              <label>Markup type
                <select value={filters.markupType} onChange={(event) => setFilters({ ...filters, markupType: event.target.value })}>
                  <option value="">Any type</option><option value="fixed">Fixed amount</option><option value="percentage">Percentage</option>
                </select>
              </label>
              <label>Sort by
                <select value={filters.sort} onChange={(event) => setFilters({ ...filters, sort: event.target.value })}>
                  <option value="">Shipping service</option><option value="newest">Last updated</option><option value="oldest">Oldest updated</option>
                </select>
              </label>
            </div>
            <div className="form-actions">
              <button type="submit" className="secondary-button">Apply filters</button>
              <button type="button" className="secondary-button" onClick={() => { setFilters(emptyFilters); load(emptyFilters) }}>Clear filters</button>
              <button type="button" className="create-button" onClick={() => edit()}>Add configuration</button>
            </div>
          </form>
          {listError ? <p className="message error" role="alert">{listError}</p>
            : !result ? <p className="message" role="status">Loading configurations…</p>
            : result.data.length === 0 ? <p className="message">No matching rate configurations.</p>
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
            <button type="button" disabled={query.page === 1} onClick={() => load(query.filters, query.page - 1)}>Previous</button>
            <span>Page {query.page} of {result.pagination.totalPages}</span>
            <button type="button" disabled={query.page >= result.pagination.totalPages} onClick={() => load(query.filters, query.page + 1)}>Next</button>
          </nav>}
        </>
      )}
    </dialog>
  )
}
