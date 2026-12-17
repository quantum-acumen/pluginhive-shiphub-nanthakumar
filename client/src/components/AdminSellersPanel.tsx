import ErrorMessage from './common/ErrorMessage'
import ErrorBoundary from './common/ErrorBoundary'
import PasswordResetRequests from './PasswordResetRequests'
import { errorMessage } from '../utils/errorHandler'
import { ReferencePagination } from './ReferencePagination'
import { useReferencePage } from '../hooks/useReferencePage'
import { memo, useEffect, useState } from 'react'
import type { Dispatch, FormEvent, SetStateAction } from 'react'
import {
  createSellerAccount,
  getCarriers,
  listSellerPage,
  updateSeller,
} from '../api/references'
import type { Carrier, Seller } from '../api/references'

interface AdminSellersPanelProps {
  onRefresh: () => void
  onSellerChange: Dispatch<SetStateAction<Seller[]>>
}

function carrierLabel(carrier: Carrier) {
  if (!carrier.isActive) return `${carrier.name} (inactive)`
  return carrier.hasRateIntegration ? carrier.name : `${carrier.name} (rates unavailable)`
}

function CarrierPicker({ carriers, value, onChange, label, showLegend = false }: {
  carriers: Carrier[]
  value: string[]
  onChange: (ids: string[]) => void
  label: string
  showLegend?: boolean
}) {
  if (carriers.length === 0) return <span>—</span>

  return (
    <fieldset className="carrier-picker" aria-label={showLegend ? undefined : label}>
      {showLegend && <legend>{label}</legend>}
      <div className="carrier-options">
        {carriers.map((carrier) => (
          <label className="carrier-option" key={carrier.id}>
            <input
              type="checkbox"
              checked={value.includes(carrier.id)}
              onChange={(event) => onChange(
                event.target.checked
                  ? [...value, carrier.id]
                  : value.filter((id) => id !== carrier.id),
              )}
            />
            <span>{carrier.name}</span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}

function AdminSellersPanel({
  onRefresh, onSellerChange,
}: AdminSellersPanelProps) {
  const directory = useReferencePage(listSellerPage)
  const sellers = directory.result?.data ?? []
  const { loading, error: loadError } = directory
  const [carriers, setCarriers] = useState<Carrier[] | null>(null)
  const [carrierError, setCarrierError] = useState<string | null>(null)
  const [carrierIds, setCarrierIds] = useState<string[]>([])
  const [editCarrierIds, setEditCarrierIds] = useState<string[] | null>(null)
  const [carrierRevision, setCarrierRevision] = useState(0)
  const [showResetRequests, setShowResetRequests] = useState(false)
  const rateCarriers = carriers?.filter((carrier) => carrier.isActive && carrier.hasRateIntegration) ?? []

  useEffect(() => {
    let active = true
    getCarriers().then((items) => {
      if (active) setCarriers(items)
    }).catch((cause: unknown) => {
      if (active) setCarrierError(errorMessage(cause, 'Unable to load carriers.'))
    })
    return () => { active = false }
  }, [carrierRevision])

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [address, setAddress] = useState('')
  const [password, setPassword] = useState('')
  const [editingSellerId, setEditingSellerId] = useState<string | null>(null)
  const [editValues, setEditValues] = useState({
    name: '',
    email: '',
    address: '',
  })

  const createAccount = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setSubmitting(true)
    setError(null)
    try {
      const selectedCarrierIds = rateCarriers.filter(({ id }) => carrierIds.includes(id)).map(({ id }) => id)
      const seller = await createSellerAccount({ name, email, address, password, carrierIds: selectedCarrierIds })
      onSellerChange((current) => [seller, ...current])
      directory.refresh()
      setName('')
      setEmail('')
      setAddress('')
      setPassword('')
      setCarrierIds([])
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to create the seller account.', true))
    } finally {
      setSubmitting(false)
    }
  }

  const toggleActive = async (seller: Seller) => {
    setError(null)
    try {
      const updated = await updateSeller(seller.id, {
        isActive: seller.isActive !== true,
      })
      onSellerChange((current) =>
        current.map((item) => item.id === seller.id ? updated : item),
      )
      directory.refresh()
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to update seller.'))
    }
  }

  const saveSeller = async (seller: Seller) => {
    setError(null)
    try {
      const updated = await updateSeller(seller.id, { ...editValues, ...(editCarrierIds ? { carrierIds: editCarrierIds } : {}) })
      onSellerChange((current) =>
        current.map((item) => item.id === seller.id ? updated : item),
      )
      directory.refresh()
      setEditingSellerId(null)
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to update seller.'))
    }
  }

  return (
    <section aria-labelledby="sellers-heading">
      <div className="page-heading">
        <div>
          <p className="eyebrow">ADMINISTRATION</p>
          <h1 id="sellers-heading">Seller accounts</h1>
        </div>
        <div className="reference-actions">
          <button className="secondary-button" type="button" aria-expanded={showResetRequests}
            onClick={() => setShowResetRequests((visible) => !visible)}>
            {showResetRequests ? 'Hide reset requests' : 'Password reset requests'}
          </button>
          <button
            className="secondary-button"
            type="button"
            disabled={loading}
            onClick={() => {
              setError(null)
              onRefresh()
              directory.refresh()
              setCarriers(null)
              setCarrierError(null)
              setCarrierRevision((current) => current + 1)
            }}
          >
            Refresh
          </button>
        </div>
      </div>

      {showResetRequests && <ErrorBoundary><PasswordResetRequests /></ErrorBoundary>}
      <form className="create-form" onSubmit={createAccount}>
        <h2>Create a seller account</h2>
        <div className="form-grid">
          <label htmlFor="admin-seller-name">
            Seller name
            <input
              id="admin-seller-name"
              autoComplete="organization"
              maxLength={120}
              required
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label htmlFor="admin-seller-email">
            Email
            <input
              id="admin-seller-email"
              type="email"
              autoComplete="email"
              maxLength={254}
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          <label htmlFor="admin-seller-address">
            Business address
            <input
              id="admin-seller-address"
              autoComplete="street-address"
              maxLength={500}
              value={address}
              onChange={(event) => setAddress(event.target.value)}
            />
          </label>
          <label htmlFor="admin-seller-password">
            Temporary password
            <input
              id="admin-seller-password"
              type="password"
              autoComplete="new-password"
              minLength={8}
              maxLength={128}
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
        </div>
        {rateCarriers.length > 0 && (
          <CarrierPicker
            carriers={rateCarriers}
            value={carrierIds}
            onChange={setCarrierIds}
            label="Permitted carriers"
            showLegend
          />
        )}
        {carrierError && <ErrorMessage message={carrierError} onRetry={() => {
          setCarrierError(null)
          setCarrierRevision((current) => current + 1)
        }} />}
        <div className="form-actions">
          <button className="create-button" type="submit" disabled={submitting}>
            {submitting ? 'Creating…' : 'Create seller'}
          </button>
        </div>
      </form>

      <ErrorMessage message={error} onClose={() => setError(null)} />
      <ErrorMessage message={loadError} onRetry={() => directory.refresh()} />
      {loading && <p className="message" role="status">Loading sellers…</p>}
      {!loading && !error && !loadError && sellers.length === 0 && (
        <p className="message">No seller accounts yet.</p>
      )}
      {!loading && sellers.length > 0 && (
        <div className="table-card">
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Seller</th>
                  <th>Email</th>
                  <th>Address</th>
                  <th>Permitted carriers</th>
                  <th>Account</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {sellers.map((seller) => (
                  <tr key={seller.id}>
                    <td>
                      {editingSellerId === seller.id ? (
                        <input
                          aria-label={`Seller name for ${seller.email}`}
                          maxLength={120}
                          required
                          value={editValues.name}
                          onChange={(event) =>
                            setEditValues((current) => ({
                              ...current,
                              name: event.target.value,
                            }))
                          }
                        />
                      ) : seller.name}
                    </td>
                    <td>
                      {editingSellerId === seller.id ? (
                        <input
                          aria-label={`Seller email for ${seller.name}`}
                          type="email"
                          maxLength={254}
                          required
                          value={editValues.email}
                          onChange={(event) =>
                            setEditValues((current) => ({
                              ...current,
                              email: event.target.value,
                            }))
                          }
                        />
                      ) : seller.email}
                    </td>
                    <td>
                      {editingSellerId === seller.id ? (
                        <input
                          aria-label={`Business address for ${seller.name}`}
                          maxLength={500}
                          value={editValues.address}
                          onChange={(event) =>
                            setEditValues((current) => ({
                              ...current,
                              address: event.target.value,
                            }))
                          }
                        />
                      ) : seller.address || '—'}
                    </td>
                    <td>
                      {editingSellerId === seller.id && carriers ? (
                        <CarrierPicker
                          carriers={rateCarriers}
                          value={editCarrierIds ?? seller.carrierIds}
                          onChange={setEditCarrierIds}
                          label={`Permitted carriers for ${seller.name}`}
                        />
                      ) : seller.carrierIds.map((id) => carriers?.find((carrier) => carrier.id === id))
                        .filter((carrier) => carrier !== undefined)
                        .map(carrierLabel).join(', ') || '—'}
                    </td>
                    <td>
                      {seller.isActive === null
                        ? 'No login account'
                        : seller.isActive
                          ? 'Active'
                          : 'Deactivated'}
                    </td>
                    <td>
                      {editingSellerId === seller.id ? (
                        <>
                          <button
                            className="secondary-button"
                            type="button"
                            onClick={() => void saveSeller(seller)}
                          >
                            Save
                          </button>
                          <button
                            className="secondary-button"
                            type="button"
                            onClick={() => setEditingSellerId(null)}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          className="secondary-button"
                          type="button"
                          onClick={() => {
                            setEditingSellerId(seller.id)
                            setEditCarrierIds(null)
                            setEditValues({
                              name: seller.name,
                              email: seller.email,
                              address: seller.address ?? '',
                            })
                          }}
                        >
                          Edit
                        </button>
                      )}
                      {seller.isActive !== null && (
                        <button
                          className="secondary-button"
                          type="button"
                          onClick={() => void toggleActive(seller)}
                        >
                          {seller.isActive ? 'Deactivate' : 'Reactivate'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <ReferencePagination pagination={directory.result?.pagination} onChange={directory.changePage} label="Seller account pages" />
    </section>
  )
}

export default memo(AdminSellersPanel)
