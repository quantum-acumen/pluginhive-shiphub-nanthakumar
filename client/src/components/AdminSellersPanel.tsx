import { memo, useState } from 'react'
import type { Dispatch, FormEvent, SetStateAction } from 'react'
import {
  createSellerAccount,
  updateSeller,
} from '../api/references'
import type { Seller } from '../api/references'
import { ApiError } from '../api/request'

interface AdminSellersPanelProps {
  sellers: Seller[]
  loading: boolean
  loadError: string | null
  onRefresh: () => void
  onSellerChange: Dispatch<SetStateAction<Seller[]>>
}

function AdminSellersPanel({
  sellers, loading, loadError, onRefresh, onSellerChange,
}: AdminSellersPanelProps) {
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
      const seller = await createSellerAccount({ name, email, address, password })
      onSellerChange((current) => [seller, ...current])
      setName('')
      setEmail('')
      setAddress('')
      setPassword('')
    } catch (cause) {
      setError(
        cause instanceof ApiError && cause.details?.length
          ? `${cause.message} ${cause.details.join(' ')}`
          : cause instanceof Error
            ? cause.message
            : 'Unable to create the seller account.',
      )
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
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to update seller.')
    }
  }

  const saveSeller = async (seller: Seller) => {
    setError(null)
    try {
      const updated = await updateSeller(seller.id, editValues)
      onSellerChange((current) =>
        current.map((item) => item.id === seller.id ? updated : item),
      )
      setEditingSellerId(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to update seller.')
    }
  }

  return (
    <section aria-labelledby="sellers-heading">
      <div className="page-heading">
        <div>
          <p className="eyebrow">ADMINISTRATION</p>
          <h1 id="sellers-heading">Seller accounts</h1>
        </div>
        <button
          className="secondary-button"
          type="button"
          disabled={loading}
          onClick={() => {
            setError(null)
            onRefresh()
          }}
        >
          Refresh
        </button>
      </div>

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
        <div className="form-actions">
          <button className="create-button" type="submit" disabled={submitting}>
            {submitting ? 'Creating…' : 'Create seller'}
          </button>
        </div>
      </form>

      {(error || loadError) && <p className="message error" role="alert">{error || loadError}</p>}
      {loading && <p className="message" role="status">Loading sellers…</p>}
      {!loading && !error && !loadError && sellers.length === 0 && (
        <p className="message">No seller accounts have been created.</p>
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
    </section>
  )
}

export default memo(AdminSellersPanel)
