import { useEffect, useState } from 'react'
import { getOrder, getOrders } from './api/orders'
import type { ShippingOrder } from './types/order'
import './App.css'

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
  const [selectedId, setSelectedId] = useState(orderIdFromHash)
  const [selectedOrder, setSelectedOrder] = useState<ShippingOrder | null>(null)
  const [loading, setLoading] = useState(true)
  const [detailLoading, setDetailLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)

  useEffect(() => {
    const syncRoute = () => setSelectedId(orderIdFromHash())
    window.addEventListener('hashchange', syncRoute)
    return () => window.removeEventListener('hashchange', syncRoute)
  }, [])

  useEffect(() => {
    let active = true
    getOrders()
      .then((result) => {
        if (active) setOrders(result)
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
  }, [])

  useEffect(() => {
    if (!selectedId) {
      setSelectedOrder(null)
      setDetailError(null)
      return
    }

    let active = true
    setDetailLoading(true)
    setDetailError(null)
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
                <strong>{orders.length}</strong>
                <span>total orders</span>
              </div>
            </div>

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
          </section>
        )}
      </main>
      <footer className="footer">ShipHub <span>·</span> Shipping management</footer>
    </div>
  )
}

export default App
