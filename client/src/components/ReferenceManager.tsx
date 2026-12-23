// import CarrierCapabilitiesFields from './CarrierCapabilitiesFields'
import { prepareCarrierCapabilities } from '../utils/carrierCapabilities'
import ErrorMessage from './common/ErrorMessage'
import { errorMessage } from '../utils/errorHandler'
import { ReferencePagination } from './ReferencePagination'
import { useReferencePage } from '../hooks/useReferencePage'
import CarrierServicesPanel from './CarrierServicesPanel'
import RateConfigurationDialog from './RateConfigurationDialog'
import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import {
  createCarrier,
  createSeller,
  deleteSeller,
  getCarriers,
  getPermittedCarriers,
  listCarrierPage,
  getSellers,
  updateCarrier,
  updateSeller,
} from '../api/references'
import type {
  Carrier,
  CarrierInput,
  PermittedCarrier,
  Seller,
  SellerInput,
} from '../api/references'
import { toast } from 'react-toastify'

type ReferenceKind = 'sellers' | 'carriers' | 'permitted'

function ReferenceManager({ kind }: { kind: ReferenceKind }) {
  if (kind === 'sellers') return <SellersPanel />
  return kind === 'carriers' ? <CarriersPanel /> : <PermittedCarriersPanel />
}

function PermittedCarriersPanel() {
  const [carriers, setCarriers] = useState<PermittedCarrier[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    getPermittedCarriers().then((items) => {
      if (active) setCarriers(items)
    }).catch((cause: unknown) => {
      if (active) setError(errorMessage(cause, 'Unable to load your carriers.'))
    })
    return () => { active = false }
  }, [])
  return (
    <section aria-labelledby="permitted-carriers-heading">
      <h1 id="permitted-carriers-heading">Your carriers</h1>
      {error ? <ErrorMessage message={error} />
        : carriers === null ? <p className="message" role="status">Loading carriers…</p>
        : carriers.length ? <ul>{carriers.map((carrier) => (
          <li key={carrier.id}>{carrier.name}{carrier.hasRateIntegration ? '' : ' (rates unavailable)'}</li>
        ))}</ul>
        : <p className="message">No active carriers are assigned to your account. Contact an administrator to request access.</p>}
    </section>
  )
}

function SellersPanel() {
  const [sellers, setSellers] = useState<Seller[]>([])
  const [carriers, setCarriers] = useState<Carrier[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<SellerInput>({
    name: '',
    email: '',
    address: '',
    carrierId: '',
  })

  useEffect(() => {
    let active = true
    Promise.all([getSellers(), getCarriers()])
      .then(([sellerList, carrierList]) => {
        if (active) {
          setSellers(sellerList)
          setCarriers(carrierList)
        }
      })
      .catch((cause: unknown) => {
        if (active) setError(errorMessage(cause, 'Unable to load sellers.'))
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [])

  const resetForm = () => {
    setForm({ name: '', email: '', address: '', carrierId: '' })
    setEditingId(null)
  }

  const editSeller = (seller: Seller) => {
    setForm({
      name: seller.name,
      email: seller.email,
      address: seller.address ?? '',
      carrierId: seller.carrierId ?? '',
    })
    setEditingId(seller.id)
    setError(null)
  }

  const refreshCarriers = async () => {
    try {
      setCarriers(await getCarriers())
    } catch (cause: unknown) {
      setError(
        `Seller saved, but carrier counts could not be refreshed: ${errorMessage(cause, 'request failed.')}`,
      )
    }
  }

  const submitSeller = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setSaving(true)
    setError(null)
    const input: SellerInput = {
      name: form.name,
      email: form.email,
      address: form.address?.trim() || null,
      carrierId: form.carrierId || null,
    }

    try {
      const savedSeller = editingId
        ? await updateSeller(editingId, input)
        : await createSeller(input)
      setSellers((current) =>
        editingId
          ? current.map((seller) =>
              seller.id === editingId ? savedSeller : seller,
            )
          : [savedSeller, ...current],
      )
      toast.success(editingId ? 'Seller updated.' : 'Seller added.')
      resetForm()
      await refreshCarriers()
    } catch (cause: unknown) {
      setError(errorMessage(cause, 'Unable to save this seller.'))
    } finally {
      setSaving(false)
    }
  }

  const removeSeller = async (seller: Seller) => {
    if (!window.confirm(`Delete ${seller.name}?`)) return
    setError(null)
    try {
      await deleteSeller(seller.id)
      setSellers((current) => current.filter((item) => item.id !== seller.id))
      toast.info('Seller deleted.')
      if (editingId === seller.id) resetForm()
      await refreshCarriers()
    } catch (cause: unknown) {
      setError(errorMessage(cause, 'Unable to delete this seller.'))
    }
  }

  return (
    <div className="reference-layout">
      <form className="create-form" onSubmit={submitSeller}>
        <h2>{editingId ? 'Edit seller' : 'Add a seller'}</h2>
        <div className="form-grid">
          <label>
            Seller name
            <input
              required
              maxLength={120}
              value={form.name}
              onChange={(event) =>
                setForm((current) => ({ ...current, name: event.target.value }))
              }
            />
          </label>
          <label>
            Email
            <input
              required
              type="email"
              maxLength={254}
              value={form.email}
              onChange={(event) =>
                setForm((current) => ({ ...current, email: event.target.value }))
              }
            />
          </label>
          <label>
            Address
            <input
              maxLength={500}
              value={form.address ?? ''}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  address: event.target.value,
                }))
              }
            />
          </label>
          <label>
            Preferred carrier
            <select
              value={form.carrierId ?? ''}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  carrierId: event.target.value,
                }))
              }
            >
              <option value="">Not assigned</option>
              {carriers.map((carrier) => (
                <option key={carrier.id} value={carrier.id}>
                  {carrier.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        {error && <ErrorMessage message={error} />}
        <div className="form-actions">
          {editingId && (
            <button
              className="secondary-button"
              type="button"
              onClick={resetForm}
              disabled={saving}
            >
              Cancel
            </button>
          )}
          <button className="create-button" type="submit" disabled={saving}>
            {saving ? 'Saving…' : editingId ? 'Save changes' : 'Add seller'}
          </button>
        </div>
      </form>

      <div>
        <h2 className="reference-list-heading">Sellers</h2>
        {loading && <p className="message">Loading sellers…</p>}
        {!loading && !error && sellers.length === 0 && (
          <p className="message">No sellers added yet.</p>
        )}
        {!loading && sellers.length > 0 && (
          <div className="table-card">
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Seller</th>
                    <th>Address</th>
                    <th>Preferred carrier</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {sellers.map((seller) => (
                    <tr key={seller.id}>
                      <td>
                        <strong>{seller.name}</strong>
                        <span className="reference-secondary">{seller.email}</span>
                      </td>
                      <td>{seller.address || '—'}</td>
                      <td>{seller.carrierName || 'Not assigned'}</td>
                      <td>
                        <div className="reference-actions">
                          <button
                            className="secondary-button"
                            type="button"
                            onClick={() => editSeller(seller)}
                          >
                            Edit
                          </button>
                          <button
                            className="danger-button"
                            type="button"
                            onClick={() => removeSeller(seller)}
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function CarriersPanel() {
  const directory = useReferencePage(listCarrierPage)
  const carriers = directory.result?.data ?? []
  const { loading } = directory
  const [rateCarrier, setRateCarrier] = useState<Carrier | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<CarrierInput>({
    name: '', code: '', trackingUrlTemplate: '', contactEmail: '', phone: '',
  })
  const editingCarrier = carriers.find((carrier) => carrier.id === editingId)

  const resetForm = () => {
    setForm({ name: '', code: '', trackingUrlTemplate: '', contactEmail: '', phone: '' })
    setEditingId(null)
  }

  const editCarrier = (carrier: Carrier) => {
    setForm({
      name: carrier.name,
      shippingCapabilities: carrier.shippingCapabilities,
      code: carrier.code,
      trackingUrlTemplate: carrier.trackingUrlTemplate ?? '',
      contactEmail: carrier.contactEmail ?? '',
      phone: carrier.phone ?? '',
    })
    setEditingId(carrier.id)
    setError(null)
  }

  const submitCarrier = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setSaving(true)
    setError(null)
    const input: CarrierInput = {
      name: form.name,
      shippingCapabilities: prepareCarrierCapabilities(form.shippingCapabilities),
      code: form.code.trim(),
      trackingUrlTemplate: form.trackingUrlTemplate.trim(),
      contactEmail: form.contactEmail?.trim() || null,
      phone: form.phone?.trim() || null,
    }

    try {
      const { trackingUrlTemplate, ...details } = input
      if (editingId) {
        await updateCarrier(editingId, trackingUrlTemplate ? input : details)
        toast.success('Carrier updated.')
        resetForm()
      } else {
        editCarrier(await createCarrier(input))
        toast.success('Carrier added.')
      }
      directory.refresh()
    } catch (cause: unknown) {
      setError(errorMessage(cause, 'Unable to save this carrier.', true))
    } finally {
      setSaving(false)
    }
  }

  const toggleCarrier = async (carrier: Carrier) => {
    setSaving(true)
    setError(null)
    try {
      const updated = await updateCarrier(carrier.id, { isActive: !carrier.isActive })
      directory.refresh()
      toast.success(updated.isActive ? 'Carrier activated.' : 'Carrier deactivated.')
    } catch (cause: unknown) {
      setError(errorMessage(cause, 'Unable to update carrier status.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="reference-layout">
      {rateCarrier && <RateConfigurationDialog carrier={rateCarrier} onClose={() => setRateCarrier(null)} />}
      <form className="create-form" onSubmit={submitCarrier}>
        <h2>{editingId ? 'Edit carrier' : 'Add a carrier'}</h2>
        <div className="form-grid">
          <label>
            Carrier name
            <input
              required
              maxLength={120}
              value={form.name}
              placeholder="e.g. ABC Courier"
              onChange={(event) =>
                setForm((current) => ({ ...current, name: event.target.value }))
              }
            />
          </label>
          <label>
            Carrier code
            <input
              required
              maxLength={30}
              pattern="[A-Za-z0-9](?:[A-Za-z0-9_]|\x2d){0,29}"
              readOnly={editingCarrier?.hasRateIntegration}
              value={form.code}
              placeholder="e.g. ABC"
              onChange={(event) =>
                setForm((current) => ({ ...current, code: event.target.value }))
              }
            />
          </label>
          <label>
            Contact email
            <input
              type="email"
              maxLength={254}
              value={form.contactEmail ?? ''}
              placeholder="contact@carrier.example.com"
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  contactEmail: event.target.value,
                }))
              }
            />
          </label>
          <label>
            Phone
            <input
              maxLength={40}
              value={form.phone ?? ''}
              placeholder="+1 555-555-5555"
              onChange={(event) =>
                setForm((current) => ({ ...current, phone: event.target.value }))
              }
            />
          </label>
          <label className="tracking-template-field">
            Tracking URL template
            <input
              type="url"
              required={!editingId || Boolean(editingCarrier?.trackingUrlTemplate)}
              maxLength={500}
              aria-describedby="tracking-template-help"
              value={form.trackingUrlTemplate}
              placeholder='https://tracking.abc.courier.example/{trackingNumber}'
              onChange={(event) =>
                setForm((current) => ({ ...current, trackingUrlTemplate: event.target.value }))
              }
            />
            <span id="tracking-template-help" className="reference-secondary">
              Use an HTTPS address with {'{trackingNumber}'} where the tracking number goes.
            </span>
          </label>
        </div>
        {/* <CarrierCapabilitiesFields value={form.shippingCapabilities}
          onChange={(shippingCapabilities) => setForm((current) => ({ ...current, shippingCapabilities }))} /> */}
        {error && <ErrorMessage message={error} />}
        <div className="form-actions">
          {editingId && (
            <button
              className="secondary-button"
              type="button"
              onClick={resetForm}
              disabled={saving}
            >
              Cancel
            </button>
          )}
          <button className="create-button" type="submit" disabled={saving}>
            {saving ? 'Saving…' : editingId ? 'Save changes' : 'Add carrier'}
          </button>
        </div>
      </form>
      {editingId && <CarrierServicesPanel key={editingId} carrierId={editingId} onChange={() => directory.refresh()} />}

      <div>
        <h2 className="reference-list-heading">Carriers</h2>
        <ErrorMessage message={directory.error} onRetry={() => directory.refresh()} />
        {loading && <p className="message" role="status">Loading carriers…</p>}
        {!loading && !directory.error && carriers.length === 0 && (
          <p className="message">No carriers added yet.</p>
        )}
        {!loading && carriers.length > 0 && (
          <div className="table-card">
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Carrier</th>
                    <th>Phone</th>
                    <th>Carrier code</th>
                    <th>Rate integration</th>
                    <th>Tracking template</th>
                    <th>Status</th>
                    <th>Sellers</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {carriers.map((carrier) => (
                    <tr key={carrier.id}>
                      <td>
                        <strong>{carrier.name}</strong>
                        <span className="reference-secondary">
                          {carrier.contactEmail || 'No contact email'}
                        </span>
                      </td>
                      <td>{carrier.phone || '—'}</td>
                      <td>{carrier.carrierCode}</td>
                      <td>
                        <div className="reference-actions">
                          <span>{carrier.serviceName ?? 'Unconfigured'}</span>
                          <button type="button" className="secondary-button rate-edit-button"
                            aria-label={`Edit rate configuration for ${carrier.name}`} aria-haspopup="dialog"
                            onClick={() => setRateCarrier(carrier)}>
                            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M12 20h9M15 5l4 4M4 20l4-1 12-12a2.8 2.8 0 0 0-4-4L4 15z" />
                            </svg>
                          </button>
                        </div>
                      </td>
                      <td>{carrier.trackingUrlTemplate ? 'Configured' : 'Missing'}</td>
                      <td>{carrier.isActive ? 'Active' : 'Deactivated'}</td>
                      <td>{carrier.sellerCount}</td>
                      <td>
                        <div className="reference-actions">
                          <button
                            className="secondary-button"
                            type="button"
                            onClick={() => editCarrier(carrier)}
                          >
                            Edit
                          </button>
                          <button
                            className="secondary-button"
                            type="button"
                            disabled={saving}
                            onClick={() => void toggleCarrier(carrier)}
                          >
                            {carrier.isActive ? 'Deactivate' : 'Activate'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        <ReferencePagination pagination={directory.result?.pagination} onChange={directory.changePage} label="Carrier pages" />
      </div>
    </div>
  )
}

export default ReferenceManager
