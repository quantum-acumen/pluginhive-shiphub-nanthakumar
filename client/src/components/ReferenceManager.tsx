import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import {
  createCarrier,
  createSeller,
  deleteCarrier,
  deleteSeller,
  getCarriers,
  getSellers,
  updateCarrier,
  updateSeller,
} from '../api/references'
import type {
  Carrier,
  CarrierInput,
  Seller,
  SellerInput,
} from '../api/references'
import { toast } from 'react-toastify'

type ReferenceKind = 'sellers' | 'carriers'

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback
}

function ReferenceManager({ kind }: { kind: ReferenceKind }) {
  return kind === 'sellers' ? <SellersPanel /> : <CarriersPanel />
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
        {error && <p className="message error" role="alert">{error}</p>}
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
  const [carriers, setCarriers] = useState<Carrier[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<CarrierInput>({
    name: '',
    contactEmail: '',
    phone: '',
  })

  useEffect(() => {
    let active = true
    getCarriers()
      .then((carrierList) => {
        if (active) setCarriers(carrierList)
      })
      .catch((cause: unknown) => {
        if (active) setError(errorMessage(cause, 'Unable to load carriers.'))
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [])

  const resetForm = () => {
    setForm({ name: '', contactEmail: '', phone: '' })
    setEditingId(null)
  }

  const editCarrier = (carrier: Carrier) => {
    setForm({
      name: carrier.name,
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
      contactEmail: form.contactEmail?.trim() || null,
      phone: form.phone?.trim() || null,
    }

    try {
      const savedCarrier = editingId
        ? await updateCarrier(editingId, input)
        : await createCarrier(input)
      setCarriers((current) =>
        editingId
          ? current.map((carrier) =>
              carrier.id === editingId ? savedCarrier : carrier,
            )
          : [savedCarrier, ...current],
      )
      toast.success(editingId ? 'Carrier updated.' : 'Carrier added.')
      resetForm()
    } catch (cause: unknown) {
      setError(errorMessage(cause, 'Unable to save this carrier.'))
    } finally {
      setSaving(false)
    }
  }

  const removeCarrier = async (carrier: Carrier) => {
    if (!window.confirm(`Delete ${carrier.name}?`)) return
    setError(null)
    try {
      await deleteCarrier(carrier.id)
      setCarriers((current) => current.filter((item) => item.id !== carrier.id))
      toast.info('Carrier deleted.')
      if (editingId === carrier.id) resetForm()
    } catch (cause: unknown) {
      setError(errorMessage(cause, 'Unable to delete this carrier.'))
    }
  }

  return (
    <div className="reference-layout">
      <form className="create-form" onSubmit={submitCarrier}>
        <h2>{editingId ? 'Edit carrier' : 'Add a carrier'}</h2>
        <div className="form-grid">
          <label>
            Carrier name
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
            Contact email
            <input
              type="email"
              maxLength={254}
              value={form.contactEmail ?? ''}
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
              maxLength={500}
              value={form.phone ?? ''}
              onChange={(event) =>
                setForm((current) => ({ ...current, phone: event.target.value }))
              }
            />
          </label>
        </div>
        {error && <p className="message error" role="alert">{error}</p>}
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

      <div>
        <h2 className="reference-list-heading">Carriers</h2>
        {loading && <p className="message">Loading carriers…</p>}
        {!loading && !error && carriers.length === 0 && (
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
                            className="danger-button"
                            type="button"
                            onClick={() => removeCarrier(carrier)}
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

export default ReferenceManager
