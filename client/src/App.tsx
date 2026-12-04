import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import {
  createOrder as createOrderRequest,
  getOrder,
  getOrders,
  updateOrderStatus as updateOrderStatusRequest,
} from './api/orders'
import ReferenceManager from './components/ReferenceManager'
import type { CreateOrderInput, OrderStatus, ShippingOrder } from './types/order'
import { ORDER_STATUSES } from './types/order'
import './App.css'
import { ToastContainer, toast } from 'react-toastify';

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

function isOrderStatus(value: string): value is OrderStatus {
  return ORDER_STATUSES.some((status) => status === value)
}

function App() {
  const [activeSection, setActiveSection] = useState<
    'orders' | 'sellers' | 'carriers'
  >('orders')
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
  const [searchText, setSearchText] = useState('')
  const [customerSearch, setCustomerSearch] = useState('')
  const [statusUpdatingId, setStatusUpdatingId] = useState<string | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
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
    getOrders(page, 10, customerSearch)
      .then((result) => {
        if (active) {
          const resultIds = new Set(result.data.map((order) => order.id))
          const newOrders =
            page === 1
              ? [...pendingCreatedOrders.current.values()].filter(
                  (order) =>
                    !resultIds.has(order.id) &&
                    (!customerSearch ||
                      order.customerName
                        .toLowerCase()
                        .includes(customerSearch.toLowerCase())),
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
  }, [customerSearch, page])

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
    setActiveSection('orders')
    window.location.hash = '/'
  }

  const showReferenceSection = (section: 'sellers' | 'carriers') => {
    setActiveSection(section)
    setSelectedId(null)
    window.location.hash = '/'
  }

  const updateForm = (changes: Partial<CreateOrderInput>) => {
    setForm((current) => ({ ...current, ...changes }))
    submissionKey.current = null
  }

  const searchOrders = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const nextSearch = searchText.trim()
    if (nextSearch === customerSearch && page === 1) return
    setError(null)
    setLoading(true)
    setCustomerSearch(nextSearch)
    setPage(1)
  }

  const clearCustomerSearch = () => {
    if (!customerSearch && page === 1) {
      setSearchText('')
      return
    }
    setSearchText('')
    setError(null)
    setLoading(true)
    setCustomerSearch('')
    setPage(1)
  }

  const updateStatus = async (order: ShippingOrder, status: OrderStatus) => {
    setStatusUpdatingId(order.id)
    setStatusError(null)
    try {
      const updatedOrder = await updateOrderStatusRequest(order.id, status)
      setOrders((current) =>
        current.map((item) => (item.id === order.id ? updatedOrder : item)),
      )
      setSelectedOrder((current) =>
        current?.id === order.id ? updatedOrder : current,
      )
      toast.success(`${order.orderNumber} updated to ${status}.`)
    } catch (cause: unknown) {
      setStatusError(
        cause instanceof Error ? cause.message : 'Unable to update order status.',
      )
    } finally {
      setStatusUpdatingId(null)
    }
  }

  const submitOrder = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setCreateLoading(true)
    setCreateError(null)

    try {
      submissionKey.current ??= crypto.randomUUID()
      const order = await createOrderRequest(form, submissionKey.current)
      const matchesSearch =
        !customerSearch ||
        order.customerName.toLowerCase().includes(customerSearch.toLowerCase())
      if (matchesSearch) {
        pendingCreatedOrders.current.set(order.id, order)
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
      }
      setPage(1)
      setCreateOpen(false)
      setForm(emptyOrderForm())
      submissionKey.current = null

      toast.success(`Order ${order.orderNumber} created successfully.`);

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
        <nav className="primary-nav" aria-label="Main navigation">
          <button
            className={activeSection === 'orders' ? 'active' : ''}
            aria-current={activeSection === 'orders' ? 'page' : undefined}
            onClick={showOrders}
            type="button"
          >
            Orders
          </button>
          <button
            className={activeSection === 'sellers' ? 'active' : ''}
            aria-current={activeSection === 'sellers' ? 'page' : undefined}
            onClick={() => showReferenceSection('sellers')}
            type="button"
          >
            Sellers
          </button>
          <button
            className={activeSection === 'carriers' ? 'active' : ''}
            aria-current={activeSection === 'carriers' ? 'page' : undefined}
            onClick={() => showReferenceSection('carriers')}
            type="button"
          >
            Carriers
          </button>
        </nav>
      </header>

      <main className="page-content">
        {activeSection !== 'orders' ? (
          <section aria-labelledby="reference-heading">
            <div className="page-heading">
              <div>
                {/* <p className="eyebrow">REFERENCE DATA</p> */}
                <h1 id="reference-heading">
                  {activeSection === 'sellers' ? 'Sellers' : 'Carriers'}
                </h1>
                {/* <p className="subtitle">
                  Keep seller and carrier contact details up to date.
                </p> */}
              </div>
            </div>
            {activeSection === 'sellers' && (
              <p className="reference-note">
                Orders are currently shared. Seller accounts and per-seller
                order access are not enabled.
              </p>
            )}
            <ReferenceManager kind={activeSection} />
          </section>
        ) : selectedId ? (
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
                {/* <p className="eyebrow">OVERVIEW</p> */}
                <h1 id="orders-heading">Shipping orders</h1>
                {/* <p className="subtitle">Track and manage your shipments in one place.</p> */}
              </div>
              <div className="order-count">
                <strong>{pagination.totalRecords}</strong>
                <span>{customerSearch ? 'matching orders' : 'total orders'}</span>
              </div>
            </div>
            <div className="orders-toolbar">
              <form className="order-search" role="search" onSubmit={searchOrders}>
                <label htmlFor="customer-search">Search by customer</label>
                <div className="search-controls">
                  <input
                    id="customer-search"
                    type="search"
                    maxLength={120}
                    placeholder="Enter customer name"
                    value={searchText}
                    onChange={(event) => setSearchText(event.target.value)}
                  />
                  <button className="secondary-button" type="submit">
                    Search
                  </button>
                  {customerSearch && (
                    <button
                      className="secondary-button"
                      type="button"
                      onClick={clearCustomerSearch}
                    >
                      Clear
                    </button>
                  )}
                </div>
              </form>
              <div className="create-order-container">
                <button
                  className="create-button"
                  type="button"
                  disabled={createLoading}
                  onClick={() => {
                    setCreateOpen((open) => !open)
                    setCreateError(null)
                  }}
                >
                  {createOpen ? 'Cancel' : 'Create order'}
                </button>
              </div>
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

            {loading && <p className="message">Loading orders…</p>}
            {error && <p className="message error">{error}</p>}
            {statusError && <p className="message error" role="alert">{statusError}</p>}
            {!loading && !error && orders.length === 0 && (
              <p className="message">
                {customerSearch
                  ? `No orders found for "${customerSearch}".`
                  : 'No shipping orders yet.'}
              </p>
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
                          <td>
                            <select
                              className={`status-select status-${order.status.toLowerCase().replace(' ', '-')}`}
                              aria-label={`Update status for ${order.orderNumber}`}
                              value={order.status}
                              disabled={statusUpdatingId !== null}
                              onClick={(event) => event.stopPropagation()}
                              onChange={(event) => {
                                const nextStatus = event.target.value
                                if (isOrderStatus(nextStatus)) {
                                  void updateStatus(order, nextStatus)
                                }
                              }}
                            >
                              {ORDER_STATUSES.map((status) => (
                                <option key={status} value={status}>{status}</option>
                              ))}
                            </select>
                          </td>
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
      <ToastContainer />
      {/* <footer className="footer">ShipHub <span>·</span> Shipping management</footer> */}
    </div>
  )
}

export default App
