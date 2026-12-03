import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { createOrder as createOrderRequest, getOrder, getOrders } from './api/orders'
import type { CreateOrderInput, ShippingOrder } from './types/order'
import './App.css'

function dateOffset(days: number): string {
  const date = new Date()
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function emptyOrderForm(): CreateOrderInput {
  return {
    customerName: '',
    origin: '',
    destination: '',
    shipmentDate: dateOffset(0),
    estimatedDelivery: dateOffset(2),
    packageCount: 1,
    weightKg: 1,
  }
}

function orderIdFromHash(): string | null {
  const match = window.location.hash.match(/^#\/orders\/([^/]+)$/)
  return match ? decodeURIComponent(match[1]) : null
}

function formatDate(date: string): string {
  return new Intl.DateTimeFormat('en', {
    dateStyle: 'medium',
    timeZone: 'UTC',
  }).format(new Date(`${date}T00:00:00Z`))
}

function App() {
  const [orders, setOrders] = useState<ShippingOrder[]>([])
  const [page, setPage] = useState(1)
  const [pagination, setPagination] = useState({
    page: 1,
    pageSize: 10,
    totalRecords: 0,
    totalPages: 0,
  })
  const [selectedId, setSelectedId] = useState(orderIdFromHash)
  const [selectedOrder, setSelectedOrder] = useState<ShippingOrder | null>(null)
  const [loading, setLoading] = useState(true)
  const [detailLoading, setDetailLoading] = useState(Boolean(selectedId))
  const [error, setError] = useState<string | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [createLoading, setCreateLoading] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [createSuccess, setCreateSuccess] = useState<string | null>(null)
  const [form, setForm] = useState<CreateOrderInput>(emptyOrderForm)
  const pendingCreatedOrders = useRef(new Map<string, ShippingOrder>())
  const submissionKey = useRef<string | null>(null)

  useEffect(() => {
    const syncRoute = () => {
      const id = orderIdFromHash()
      setSelectedId(id)
      setSelectedOrder(null)
      setDetailError(null)
      setDetailLoading(Boolean(id))
    }
    window.addEventListener('hashchange', syncRoute)
    return () => window.removeEventListener('hashchange', syncRoute)
  }, [])

  useEffect(() => {
    let active = true
    getOrders(page)
      .then((result) => {
        if (active) {
          const resultIds = new Set(result.data.map((order) => order.id))
          const newOrders =
            page === 1
              ? [...pendingCreatedOrders.current.values()].filter(
                  (order) => !resultIds.has(order.id),
                )
              : []
          for (const order of result.data) {
            pendingCreatedOrders.current.delete(order.id)
          }
          const totalRecords = result.pagination.totalRecords + newOrders.length
          setOrders(page === 1 ? [...newOrders, ...result.data] : result.data)
          setPagination({
            ...result.pagination,
            totalRecords,
            totalPages: Math.ceil(totalRecords / result.pagination.pageSize),
          })
          setError(null)
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setError(
            cause instanceof Error ? cause.message : 'Unable to load orders.',
          )
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [page])

  useEffect(() => {
    if (!selectedId) return

    let active = true
    getOrder(selectedId)
      .then((order) => {
        if (active) setSelectedOrder(order)
      })
      .catch((cause: unknown) => {
        if (active) {
          setSelectedOrder(null)
          setDetailError(
            cause instanceof Error
              ? cause.message
              : 'Unable to load this order.',
          )
        }
      })
      .finally(() => {
        if (active) setDetailLoading(false)
      })

    return () => {
      active = false
    }
  }, [selectedId])

  const openOrder = (order: ShippingOrder) => {
    window.location.hash = `/orders/${encodeURIComponent(order.id)}`
  }

  const showOrders = () => {
    window.location.hash = '/'
  }

  const updateForm = (changes: Partial<CreateOrderInput>) => {
    setForm((current) => ({ ...current, ...changes }))
    submissionKey.current = null
  }

  const submitOrder = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setCreateLoading(true)
    setCreateError(null)
    setCreateSuccess(null)

    try {
      submissionKey.current ??= crypto.randomUUID()
      const order = await createOrderRequest(form, submissionKey.current)
      pendingCreatedOrders.current.set(order.id, order)
      setPage(1)
      setOrders((current) =>
        [order, ...current.filter((item) => item.id !== order.id)].slice(0, 10),
      )
      setPagination((current) => {
        const totalRecords = current.totalRecords + 1
        return {
          ...current,
          page: 1,
          totalRecords,
          totalPages: Math.ceil(totalRecords / current.pageSize),
        }
      })
      setCreateOpen(false)
      setForm(emptyOrderForm())
      submissionKey.current = null
      setCreateSuccess(`Order ${order.orderNumber} created successfully.`)
    } catch (cause: unknown) {
      setCreateError(
        cause instanceof Error ? cause.message : 'Unable to create order.',
      )
    } finally {
      setCreateLoading(false)
    }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#/" onClick={showOrders}>
          <span className="brand-mark" aria-hidden="true">S</span>
          <span>ShipHub</span>
        </a>
        <span className="topbar-caption">Shipping operations</span>
      </header>

      <main className="page-content">
        {selectedId ? (
          <section aria-labelledby="detail-heading">
            <button className="back-button" onClick={showOrders} type="button">
              <span aria-hidden="true">←</span> All orders
            </button>
            {detailLoading && <p className="message">Loading order details…</p>}
            {detailError && <p className="message error">{detailError}</p>}
            {selectedOrder && (
              <>
                <div className="detail-heading">
                  <div>
                    <p className="eyebrow">{selectedOrder.orderNumber}</p>
                    <h1 id="detail-heading">Order details</h1>
                  </div>
                  <span className={`status status-${selectedOrder.status.toLowerCase().replace(' ', '-')}`}>
                    {selectedOrder.status}
                  </span>
                </div>
                <div className="detail-card">
                  <div className="route-panel">
                    <div>
                      <span className="field-label">From</span>
                      <strong>{selectedOrder.origin}</strong>
                    </div>
                    <span className="route-arrow" aria-hidden="true">→</span>
                    <div>
                      <span className="field-label">To</span>
                      <strong>{selectedOrder.destination}</strong>
                    </div>
                  </div>
                  <dl className="detail-grid">
                    <div><dt>Customer</dt><dd>{selectedOrder.customerName}</dd></div>
                    <div><dt>Shipment date</dt><dd>{formatDate(selectedOrder.shipmentDate)}</dd></div>
                    <div><dt>Estimated delivery</dt><dd>{formatDate(selectedOrder.estimatedDelivery)}</dd></div>
                    <div><dt>Packages</dt><dd>{selectedOrder.packageCount}</dd></div>
                    <div><dt>Total weight</dt><dd>{selectedOrder.weightKg} kg</dd></div>
                    <div><dt>Created</dt><dd>{formatDate(selectedOrder.createdAt.slice(0, 10))}</dd></div>
                  </dl>
                </div>
              </>
            )}
          </section>
        ) : (
          <section aria-labelledby="orders-heading">
            <div className="page-heading">
              <div>
                <p className="eyebrow">OVERVIEW</p>
                <h1 id="orders-heading">Shipping orders</h1>
                <p className="subtitle">Track and manage your shipments in one place.</p>
              </div>
              <div className="order-count">
                <strong>{pagination.totalRecords}</strong>
                <span>total orders</span>
              </div>
            </div>
            <div className="create-order-container">
                <button
                  className="create-button"
                  type="button"
                  disabled={createLoading}
                  onClick={() => {
                    setCreateOpen((open) => !open)
                    setCreateError(null)
                    setCreateSuccess(null)
                  }}
                >
                  {createOpen ? 'Cancel' : 'Create order'}
                </button>
              </div>

            {createOpen && (
              <form className="create-form" onSubmit={submitOrder}>
                <h2>Create a shipping order</h2>
                <div className="form-grid">
                  <label>
                    Customer name
                    <input
                      required
                      maxLength={120}
                      value={form.customerName}
                      onChange={(event) =>
                        updateForm({ customerName: event.target.value })
                      }
                    />
                  </label>
                  <label>
                    Origin
                    <input
                      required
                      maxLength={120}
                      value={form.origin}
                      onChange={(event) =>
                        updateForm({ origin: event.target.value })
                      }
                    />
                  </label>
                  <label>
                    Destination
                    <input
                      required
                      maxLength={120}
                      value={form.destination}
                      onChange={(event) =>
                        updateForm({ destination: event.target.value })
                      }
                    />
                  </label>
                  <label>
                    Shipment date
                    <input
                      required
                      type="date"
                      value={form.shipmentDate}
                      onChange={(event) =>
                        updateForm({ shipmentDate: event.target.value })
                      }
                    />
                  </label>
                  <label>
                    Estimated delivery
                    <input
                      required
                      type="date"
                      min={form.shipmentDate}
                      value={form.estimatedDelivery}
                      onChange={(event) =>
                        updateForm({ estimatedDelivery: event.target.value })
                      }
                    />
                  </label>
                  <label>
                    Packages
                    <input
                      required
                      type="number"
                      min="1"
                      step="1"
                      value={form.packageCount}
                      onChange={(event) =>
                        updateForm({ packageCount: Number(event.target.value) })
                      }
                    />
                  </label>
                  <label>
                    Total weight (kg)
                    <input
                      required
                      type="number"
                      min="0.1"
                      step="0.1"
                      value={form.weightKg}
                      onChange={(event) =>
                        updateForm({ weightKg: Number(event.target.value) })
                      }
                    />
                  </label>
                </div>
                {createError && (
                  <p className="message error" role="alert">{createError}</p>
                )}
                <div className="form-actions">
                  <button
                    className="create-button"
                    type="submit"
                    disabled={createLoading}
                  >
                    {createLoading ? 'Creating…' : 'Create order'}
                  </button>
                </div>
              </form>
            )}

            {createSuccess && (
              <p className="message success" role="status">{createSuccess}</p>
            )}
            {loading && <p className="message">Loading orders…</p>}
            {error && <p className="message error">{error}</p>}
            {!loading && !error && orders.length === 0 && (
              <p className="message">No shipping orders yet.</p>
            )}
            {!loading && !error && orders.length > 0 && (
              <div className="table-card">
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>Order</th>
                        <th>Customer</th>
                        <th>Route</th>
                        <th>Ship date</th>
                        <th>Delivery</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {orders.map((order) => (
                        <tr
                          key={order.id}
                          className="order-row"
                          onClick={() => openOrder(order)}
                        >
                          <td>
                            <a
                              className="order-link"
                              href={`#/orders/${encodeURIComponent(order.id)}`}
                              onClick={(event) => {
                                event.preventDefault()
                                openOrder(order)
                              }}
                            >
                              {order.orderNumber}
                            </a>
                          </td>
                          <td>{order.customerName}</td>
                          <td>{order.origin} <span className="inline-arrow">→</span> {order.destination}</td>
                          <td>{formatDate(order.shipmentDate)}</td>
                          <td>{formatDate(order.estimatedDelivery)}</td>
                          <td><span className={`status status-${order.status.toLowerCase().replace(' ', '-')}`}>{order.status}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
            {!loading && pagination.totalPages > 1 && (
              <div className="pagination">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => {
                    setLoading(true)
                    setPage((current) => current - 1)
                  }}
                >
                  Previous
                </button>
                <span>Page {pagination.page} of {pagination.totalPages}</span>
                <button
                  type="button"
                  disabled={page >= pagination.totalPages}
                  onClick={() => {
                    setLoading(true)
                    setPage((current) => current + 1)
                  }}
                >
                  Next
                </button>
              </div>
            )}
          </section>
        )}
      </main>
      <footer className="footer">ShipHub <span>·</span> Shipping management</footer>
    </div>
  )
}

export default App
