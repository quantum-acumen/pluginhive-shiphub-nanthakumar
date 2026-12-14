import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import {
  assignOrder,
  createOrder as createOrderRequest,
  deleteOrder,
  getOrder,
  getOrders,
  updateOrderStatus as updateOrderStatusRequest,
} from './api/orders'
import {
  clearSession,
  getCurrentUser,
  hasPendingPasswordChange,
} from './api/auth'
import type { AuthUser } from './api/auth'
import { getSellers } from './api/references'
import type { Seller } from './api/references'
import FulfilmentPanel from './components/FulfilmentPanel'
import SellerLogin from './components/SellerLogin'
import SetSellerPassword from './components/SetSellerPassword'
import AdminSellersPanel from './components/AdminSellersPanel'
import AdminOrderEditForm from './components/AdminOrderEditForm'
import { ORDER_STATUSES } from './types/order'
import type { CreateOrderInput, OrderStatus, ShippingOrder } from './types/order'
import internetIcon from './assets/internet.png'
import noInternetIcon from './assets/no-internet.png'
import settingsIcon from './assets/setting.png'
import userIcon from './assets/user.png'
import './App.css'
import { ToastContainer, toast } from 'react-toastify';
import { ApiError } from './api/request'
import { io } from 'socket.io-client'

type OrderFieldErrors = Partial<Record<keyof CreateOrderInput, string>>

function validateOrderForm(form: CreateOrderInput): OrderFieldErrors {
  const errors: OrderFieldErrors = {}
  for (const field of ['customerName', 'origin', 'destination'] as const) {
    if (!form[field].trim()) errors[field] = 'This field is required.'
  }
  if (form.estimatedDelivery < form.shipmentDate) {
    errors.estimatedDelivery = 'Delivery cannot be before the shipment date.'
  }
  if (!Number.isSafeInteger(form.packageCount) || form.packageCount < 1) {
    errors.packageCount = 'Enter at least one package.'
  }
  if (!Number.isFinite(form.weightKg) || form.weightKg < 0.01) {
    errors.weightKg = 'Enter a weight of at least 0.01 kg.'
  }
  return errors
}

function fieldErrorsFrom(details: string[] = []): OrderFieldErrors {
  const fields: (keyof CreateOrderInput)[] = [
    'customerName',
    'origin',
    'destination',
    'shipmentDate',
    'estimatedDelivery',
    'packageCount',
    'weightKg',
  ]
  return Object.fromEntries(
    details.flatMap((detail) => {
      const field = fields.find((name) => detail.startsWith(name))
      return field ? [[field, detail]] : []
    }),
  )
}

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

interface SellerDashboardProps {
  user: AuthUser
  onLogout: () => void
}

const liveConnectionWaitMs = 500

function SellerDashboard({ user, onLogout }: SellerDashboardProps) {
  const isAdmin = user.role === 'admin'
  const [orders, setOrders] = useState<ShippingOrder[]>([])
  const [sellers, setSellers] = useState<Seller[]>([])
  const [sellersLoading, setSellersLoading] = useState(isAdmin)
  const [sellersReload, setSellersReload] = useState(0)
  const [activeSection, setActiveSection] = useState<'orders' | 'sellers'>('orders')
  const [assignedSellerId, setAssignedSellerId] = useState('')
  const [page, setPage] = useState(1)
  const [pagination, setPagination] = useState({
    page: 1,
    pageSize: 10,
    totalRecords: 0,
    totalPages: 0,
  })
  const [selectedId, setSelectedId] = useState(orderIdFromHash)
  const selectedIdRef = useRef(selectedId)
  selectedIdRef.current = selectedId
  const [selectedOrder, setSelectedOrder] = useState<ShippingOrder | null>(null)
  const [loading, setLoading] = useState(true)
  const [ordersReload, setOrdersReload] = useState(0)
  const [detailLoading, setDetailLoading] = useState(Boolean(selectedId))
  const [detailReload, setDetailReload] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [createLoading, setCreateLoading] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [formErrors, setFormErrors] = useState<OrderFieldErrors>({})
  const [sellerLoadError, setSellerLoadError] = useState<string | null>(null)
  const [liveStatus, setLiveStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting')
  const [orderReadsReady, setOrderReadsReady] = useState(false)
  const [adminActionLoading, setAdminActionLoading] = useState(false)
  const [editOrderOpen, setEditOrderOpen] = useState(false)
  const [searchText, setSearchText] = useState('')
  const [customerSearch, setCustomerSearch] = useState('')
  const [form, setForm] = useState<CreateOrderInput>(emptyOrderForm)
  const pendingCreatedOrders = useRef(new Map<string, ShippingOrder>())
  const submissionKey = useRef<string | null>(null)

  useEffect(() => {
    if (!isAdmin) return
    let active = true
    getSellers(sellersReload)
      .then((result) => {
        if (active) {
          setSellers(result)
          setAssignedSellerId((current) =>
            current || result.find((seller) => seller.isActive === true)?.id || '',
          )
          setSellerLoadError(null)
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setSellerLoadError(
            cause instanceof Error ? cause.message : 'Unable to load seller accounts.',
          )
        }
      })
      .finally(() => {
        if (active) setSellersLoading(false)
      })
    return () => {
      active = false
    }
  }, [isAdmin, sellersReload])

  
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
    if (!orderReadsReady) return
    let active = true
    getOrders(page, 10, customerSearch, ordersReload)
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
  }, [customerSearch, orderReadsReady, ordersReload, page])

  useEffect(() => {
    if (!orderReadsReady || !selectedId) return

    let active = true
    getOrder(selectedId, detailReload)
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
  }, [detailReload, orderReadsReady, selectedId])

  useEffect(() => {
    const token = sessionStorage.getItem('shiphub.accessToken')
    if (!token) {
      setLiveStatus('disconnected')
      setOrderReadsReady(true)
      return
    }
    const socketBaseUrl = (import.meta.env.VITE_API_BASE_URL || window.location.origin).replace(/\/api\/v1\/?$/, '')
    const socket = io(socketBaseUrl, {
      auth: { token },
      reconnection: true,
    })
    let needsCatchUp = false
    // Subscribe before taking the first snapshot when possible. HTTP can load without the socket.
    const fallback = window.setTimeout(() => {
      needsCatchUp = true
      setOrderReadsReady(true)
    }, liveConnectionWaitMs)
    const handleOffline = () => {
      window.clearTimeout(fallback)
      needsCatchUp = true
      setOrderReadsReady(true)
      setLiveStatus('disconnected')
    }
    socket.on('connect', () => {
      window.clearTimeout(fallback)
      setLiveStatus('connected')
      setOrderReadsReady(true)
      if (needsCatchUp) {
        needsCatchUp = false
        setOrdersReload((value) => value + 1)
        if (selectedIdRef.current) setDetailReload((value) => value + 1)
      }
    })
    socket.on('disconnect', handleOffline)
    socket.on('connect_error', handleOffline)
    socket.on('shipment:status', (event: { orderId?: string }) => {
      setOrdersReload((value) => value + 1)
      if (event.orderId && event.orderId === selectedIdRef.current) setDetailReload((value) => value + 1)
    })
    return () => {
      window.clearTimeout(fallback)
      socket.removeAllListeners()
      socket.disconnect()
    }
  }, [user.id])

  const openOrder = (order: ShippingOrder) => {
    window.location.hash = `/orders/${encodeURIComponent(order.id)}`
  }

  const showOrders = () => {
    window.location.hash = '/'
  }

  const refreshSellers = () => {
    setSellersLoading(true)
    setSellerLoadError(null)
    setSellersReload((revision) => revision + 1)
  }

  const assignSelectedOrder = async () => {
    if (!selectedOrder || !assignedSellerId) return
    setAdminActionLoading(true)
    setDetailError(null)
    try {
      const updated = await assignOrder(selectedOrder.id, assignedSellerId)
      setSelectedOrder(updated)
      setOrders((current) =>
        current.map((item) => item.id === updated.id ? updated : item),
      )
      toast.success('Order assignment updated.')
    } catch (cause) {
      setDetailError(cause instanceof Error ? cause.message : 'Unable to assign this order.')
    } finally {
      setAdminActionLoading(false)
    }
  }

  const removeSelectedOrder = async () => {
    if (!selectedOrder || !window.confirm(`Delete ${selectedOrder.orderNumber}?`)) return
    setAdminActionLoading(true)
    setDetailError(null)
    try {
      await deleteOrder(selectedOrder.id)
      setOrders((current) => current.filter((item) => item.id !== selectedOrder.id))
      setPagination((current) => ({
        ...current,
        totalRecords: Math.max(0, current.totalRecords - 1),
      }))
      setSelectedOrder(null)
      showOrders()
      toast.success('Order deleted.')
    } catch (cause) {
      setDetailError(cause instanceof Error ? cause.message : 'Unable to delete this order.')
    } finally {
      setAdminActionLoading(false)
    }
  }

  const changeOrderStatus = async (status: OrderStatus) => {
    if (!selectedOrder || status === selectedOrder.status) return
    setAdminActionLoading(true)
    setDetailError(null)
    try {
      const updated = await updateOrderStatusRequest(selectedOrder.id, status)
      setSelectedOrder(updated)
      setOrders((current) =>
        current.map((item) => item.id === updated.id ? updated : item),
      )
    } catch (cause) {
      setDetailError(cause instanceof Error ? cause.message : 'Unable to update order status.')
    } finally {
      setAdminActionLoading(false)
    }
  }

  const updateForm = (changes: Partial<CreateOrderInput>) => {
    setForm((current) => ({ ...current, ...changes }))
    setFormErrors((current) => {
      const next = { ...current }
      for (const field of Object.keys(changes) as (keyof CreateOrderInput)[]) {
        delete next[field]
      }
      return next
    })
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

  const submitOrder = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const validationErrors = validateOrderForm(form)
    setFormErrors(validationErrors)
    if (isAdmin && !assignedSellerId) {
      setCreateError('Please select an active seller before creating the order.')
      return
    }
    if (Object.keys(validationErrors).length > 0) return

    setCreateLoading(true)
    setCreateError(null)

    try {
      submissionKey.current ??= crypto.randomUUID()
      const order = await createOrderRequest(
        form,
        submissionKey.current,
        isAdmin ? assignedSellerId : undefined,
      )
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
      if (page !== 1) {
        setPage(1)
        setLoading(true)
        setError(null)
      }
      setCreateOpen(false)
      setForm(emptyOrderForm())
      submissionKey.current = null

      toast.success(`Order ${order.orderNumber} created successfully.`);

    } catch (cause: unknown) {
      if (cause instanceof ApiError && cause.details) {
        setFormErrors(fieldErrorsFrom(cause.details))
      }
      if (cause instanceof ApiError && cause.code === 'SELLER_ACCOUNT_INACTIVE') {
        setCreateError(
          'Unable to create order: the selected seller account is inactive. Reactivate the seller in the Sellers tab, then try again.',
        )
      } else {
        setCreateError(
          cause instanceof Error ? cause.message : 'Unable to create order.',
        )
      }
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
            onClick={() => {
              setActiveSection('orders')
              showOrders()
            }}
            type="button"
          >
            Orders
          </button>
          {isAdmin && (
            <button
              className={activeSection === 'sellers' ? 'active' : ''}
              aria-current={activeSection === 'sellers' ? 'page' : undefined}
              onClick={() => setActiveSection('sellers')}
              type="button"
            >
              Sellers
            </button>
          )}
        </nav>
        <div className="account-controls">
          <span className="live-status" role="status" aria-live="polite">
            <img
              className="live-status-icon"
              src={liveStatus === 'connected' ? internetIcon : noInternetIcon}
              alt={`Live updates ${liveStatus}`}
              title={`Live updates ${liveStatus}`}
            />
          </span>
          <span className="account-name">
            <img
              className="account-role-icon"
              src={user.role === 'admin' ? settingsIcon : userIcon}
              alt={user.role === 'admin' ? 'Admin settings' : 'Seller account'}
              title={user.role === 'admin' ? 'Admin' : 'Seller'}
            />
            <span className="account-label">{user.name}</span>
          </span>
          <button className="secondary-button" type="button" onClick={onLogout}>
            Sign out
          </button>
        </div>
      </header>

      <main className="page-content">
        {activeSection === 'sellers' && isAdmin ? (
          <AdminSellersPanel
            sellers={sellers}
            loading={sellersLoading}
            loadError={sellerLoadError}
            onRefresh={refreshSellers}
            onSellerChange={setSellers}
          />
        ) : selectedId ? (
          <section aria-labelledby="detail-heading">
            <button className="back-button" onClick={showOrders} type="button">
              <span aria-hidden="true">←</span> All orders
            </button>
            {detailLoading && <p className="message">Loading order details…</p>}
            {detailError && (
              <div className="message error" role="alert">
                <p>{detailError}</p>
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => {
                    setDetailLoading(true)
                    setDetailError(null)
                    setDetailReload((attempt) => attempt + 1)
                  }}
                >
                  Retry
                </button>
              </div>
            )}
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
                {isAdmin && (
                  <div className="admin-order-actions">
                    <label>
                      Order status
                      <select
                        value={selectedOrder.status}
                        disabled={adminActionLoading}
                        onChange={(event) => {
                          const status = ORDER_STATUSES.find(
                            (candidate) => candidate === event.target.value,
                          )
                          if (status) void changeOrderStatus(status)
                        }}
                      >
                        {ORDER_STATUSES.map((status) => (
                          <option key={status} value={status}>{status}</option>
                        ))}
                      </select>
                    </label>
                    <>
                      <button
                        className="secondary-button"
                        type="button"
                        onClick={() => setEditOrderOpen((open) => !open)}
                      >
                        {editOrderOpen ? 'Cancel edit' : 'Edit order'}
                      </button>
                      <label>
                        Assigned seller
                        <select
                          value={assignedSellerId}
                          disabled={adminActionLoading || sellers.length === 0}
                          onChange={(event) => setAssignedSellerId(event.target.value)}
                        >
                          {sellers
                            // .filter((seller) => seller.isActive === true)
                            .map((seller) => (
                              <option key={seller.id} value={seller.id}>
                                {seller.name} ({seller.email})
                              </option>
                            ))}
                        </select>
                      </label>
                      <button
                        className="secondary-button"
                        type="button"
                        disabled={
                          adminActionLoading ||
                          !assignedSellerId ||
                          assignedSellerId === selectedOrder.sellerId
                        }
                        onClick={() => void assignSelectedOrder()}
                      >
                        {adminActionLoading ? 'Saving…' : 'Reassign order'}
                      </button>
                      <button
                        className="secondary-button danger-button"
                        type="button"
                        disabled={adminActionLoading}
                        onClick={() => void removeSelectedOrder()}
                      >
                        Delete order
                      </button>
                    </>
                  </div>
                )}
                {isAdmin && editOrderOpen && (
                  <AdminOrderEditForm
                    key={selectedOrder.id}
                    order={selectedOrder}
                    onCancel={() => setEditOrderOpen(false)}
                    onUpdated={(updatedOrder) => {
                      setSelectedOrder(updatedOrder)
                      setOrders((current) =>
                        current.map((item) =>
                          item.id === updatedOrder.id ? updatedOrder : item,
                        ),
                      )
                      setEditOrderOpen(false)
                      toast.success('Order updated.')
                    }}
                  />
                )}
                <FulfilmentPanel
                  key={selectedOrder.id}
                  order={selectedOrder}
                  onOrderUpdated={(updatedOrder) => {
                    setSelectedOrder(updatedOrder)
                    setOrders((current) =>
                      current.map((item) =>
                        item.id === updatedOrder.id ? updatedOrder : item,
                      ),
                    )
                  }}
                />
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
                  disabled={
                    createLoading ||
                    (isAdmin &&
                      !sellers.some((seller) => seller.isActive === true))
                  }
                  onClick={() => {
                    setCreateOpen((open) => !open)
                    setCreateError(null)
                  }}
                >
                  {createOpen ? 'Cancel' : 'Create order'}
                </button>
              </div>
            </div>

            {isAdmin && sellerLoadError && (
              <div className="message error" role="alert">
                <p>{sellerLoadError}</p>
                <button
                  className="secondary-button"
                  type="button"
                  onClick={refreshSellers}
                >
                  Retry seller accounts
                </button>
              </div>
            )}
            {isAdmin &&
              !sellersLoading &&
              !sellerLoadError &&
              !sellers.some((seller) => seller.isActive === true) && (
                <div className="message">
                  <p>
                    Create or activate a seller account in the Sellers tab
                    before creating or assigning orders.
                  </p>
                  <button
                    className="secondary-button"
                    type="button"
                    onClick={() => {
                      setActiveSection('sellers')
                      setCreateError(null)
                    }}
                  >
                    Go to Sellers tab
                  </button>
                </div>
              )}

            {createOpen && (
              <form className="create-form" onSubmit={submitOrder}>
                <h2>Create a shipping order</h2>
                <div className="form-grid">
                  {isAdmin && (
                    <label htmlFor="order-seller">
                      Assign seller
                      <select
                        id="order-seller"
                        required
                        value={assignedSellerId}
                        onChange={(event) => setAssignedSellerId(event.target.value)}
                      >
                        <option value="" disabled>Select an active seller</option>
                        {sellers
                          .filter((seller) => seller.isActive === true)
                          .map((seller) => (
                            <option key={seller.id} value={seller.id}>
                              {seller.name} ({seller.email})
                            </option>
                          ))}
                      </select>
                    </label>
                  )}
                  <label htmlFor="order-customer-name">
                    Customer name
                    <input
                      id="order-customer-name"
                      required
                      maxLength={120}
                      aria-invalid={Boolean(formErrors.customerName)}
                      aria-describedby={formErrors.customerName ? 'customer-name-error' : undefined}
                      value={form.customerName}
                      onChange={(event) =>
                        updateForm({ customerName: event.target.value })
                      }
                    />
                    {formErrors.customerName && <span className="field-error" id="customer-name-error">{formErrors.customerName}</span>}
                  </label>
                  <label htmlFor="order-origin">
                    Origin
                    <input
                      id="order-origin"
                      required
                      maxLength={120}
                      aria-invalid={Boolean(formErrors.origin)}
                      aria-describedby={formErrors.origin ? 'origin-error' : undefined}
                      value={form.origin}
                      onChange={(event) =>
                        updateForm({ origin: event.target.value })
                      }
                    />
                    {formErrors.origin && <span className="field-error" id="origin-error">{formErrors.origin}</span>}
                  </label>
                  <label htmlFor="order-destination">
                    Destination
                    <input
                      id="order-destination"
                      required
                      maxLength={120}
                      aria-invalid={Boolean(formErrors.destination)}
                      aria-describedby={formErrors.destination ? 'destination-error' : undefined}
                      value={form.destination}
                      onChange={(event) =>
                        updateForm({ destination: event.target.value })
                      }
                    />
                    {formErrors.destination && <span className="field-error" id="destination-error">{formErrors.destination}</span>}
                  </label>
                  <label htmlFor="order-shipment-date">
                    Shipment date
                    <input
                      id="order-shipment-date"
                      required
                      type="date"
                      aria-invalid={Boolean(formErrors.shipmentDate)}
                      aria-describedby={formErrors.shipmentDate ? 'shipment-date-error' : undefined}
                      value={form.shipmentDate}
                      onChange={(event) =>
                        updateForm({ shipmentDate: event.target.value })
                      }
                    />
                    {formErrors.shipmentDate && <span className="field-error" id="shipment-date-error">{formErrors.shipmentDate}</span>}
                  </label>
                  <label htmlFor="order-estimated-delivery">
                    Estimated delivery
                    <input
                      id="order-estimated-delivery"
                      required
                      type="date"
                      min={form.shipmentDate}
                      aria-invalid={Boolean(formErrors.estimatedDelivery)}
                      aria-describedby={formErrors.estimatedDelivery ? 'estimated-delivery-error' : undefined}
                      value={form.estimatedDelivery}
                      onChange={(event) =>
                        updateForm({ estimatedDelivery: event.target.value })
                      }
                    />
                    {formErrors.estimatedDelivery && <span className="field-error" id="estimated-delivery-error">{formErrors.estimatedDelivery}</span>}
                  </label>
                  <label htmlFor="order-package-count">
                    Packages
                    <input
                      id="order-package-count"
                      required
                      type="number"
                      min="1"
                      step="1"
                      aria-invalid={Boolean(formErrors.packageCount)}
                      aria-describedby={formErrors.packageCount ? 'package-count-error' : undefined}
                      value={form.packageCount}
                      onChange={(event) =>
                        updateForm({ packageCount: Number(event.target.value) })
                      }
                    />
                    {formErrors.packageCount && <span className="field-error" id="package-count-error">{formErrors.packageCount}</span>}
                  </label>
                  <label htmlFor="order-weight">
                    Total weight (kg)
                    <input
                      id="order-weight"
                      required
                      type="number"
                      min="0.01"
                      step="0.01"
                      aria-invalid={Boolean(formErrors.weightKg)}
                      aria-describedby={formErrors.weightKg ? 'weight-error' : undefined}
                      value={form.weightKg}
                      onChange={(event) =>
                        updateForm({ weightKg: Number(event.target.value) })
                      }
                    />
                    {formErrors.weightKg && <span className="field-error" id="weight-error">{formErrors.weightKg}</span>}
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

            {loading && <p className="message" role="status">Loading orders…</p>}
            {error && (
              <div className="message error" role="alert">
                <p>{error}</p>
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => {
                    setLoading(true)
                    setError(null)
                    setOrdersReload((attempt) => attempt + 1)
                  }}
                >
                  Retry
                </button>
              </div>
            )}
            {!loading && !error && orders.length === 0 && (
              <div className="message">
                {customerSearch
                  ? `No orders found for "${customerSearch}".`
                  : 'No shipping orders yet.'}
                {!customerSearch &&
                  isAdmin &&
                  sellers.some((seller) => seller.isActive === true) && (
                  <button
                    className="secondary-button"
                    type="button"
                    onClick={() => setCreateOpen(true)}
                  >
                    Create your first order
                  </button>
                )}
              </div>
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
                            <span className={`status status-${order.status.toLowerCase().replace(' ', '-')}`}>
                              {order.status}
                            </span>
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

function App() {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [passwordChangePending, setPasswordChangePending] = useState(hasPendingPasswordChange)
  const [authLoading, setAuthLoading] = useState(true)
  const [authError, setAuthError] = useState<string | null>(null)
  const [successMessage, setSuccessMessage] = useState<string | null>(null)

  const returnToSignIn = (message: string | null = null) => {
    clearSession()
    setUser(null)
    setPasswordChangePending(false)
    setAuthError(null)
    setSuccessMessage(message)
    window.location.hash = '/'
  }

  useEffect(() => {
    let active = true
    const handleUnauthorized = () => {
      clearSession()
      if (active) {
        setUser(null)
        setPasswordChangePending(false)
        setSuccessMessage(null)
        setAuthError('Your session has expired. Please sign in again.')
        window.location.hash = '/'
      }
    }

    window.addEventListener('shiphub:unauthorized', handleUnauthorized)
    getCurrentUser()
      .then((currentUser) => {
        if (active) setUser(currentUser)
      })
      .catch((cause: unknown) => {
        if (active) {
          setAuthError(
            cause instanceof Error
              ? cause.message
              : 'Unable to verify your seller session.',
          )
        }
      })
      .finally(() => {
        if (active) setAuthLoading(false)
      })

    return () => {
      active = false
      window.removeEventListener('shiphub:unauthorized', handleUnauthorized)
    }
  }, [])

  if (authLoading) {
    return <main className="auth-page"><p role="status">Checking seller session…</p></main>
  }
  if (passwordChangePending) {
    return (
      <SetSellerPassword
        onComplete={() => returnToSignIn('Password updated. Sign in with your new password.')}
        onBackToLogin={() => returnToSignIn()}
      />
    )
  }
  if (!user) {
    return (
      <SellerLogin
        initialError={authError}
        successMessage={successMessage}
        onSignIn={(result) => {
          setAuthError(null)
          setSuccessMessage(null)
          if (result.status === 'password-change') {
            setPasswordChangePending(true)
            window.location.hash = '/set-password'
          } else {
            setUser(result.user)
          }
        }}
      />
    )
  }
  return (
    <SellerDashboard
      user={user}
      onLogout={() => returnToSignIn()}
    />
  )
}

export default App
