import ErrorBoundary from './common/ErrorBoundary'
import ErrorMessage from './common/ErrorMessage'
import { ApiError, errorMessage, fieldErrorsFor } from '../utils/errorHandler'
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ToastContainer, toast } from 'react-toastify'
import { io } from 'socket.io-client'
import {
  assignOrder,
  createOrder as createOrderRequest,
  deleteOrder,
  getDashboardOrders,
  getCarrierRates,
  getOrder,
  getOrders,
  searchOrders as fetchOrderSearch,
  updateOrderStatus as updateOrderStatusRequest,
} from '../api/orders'
import { request } from '../api/request'
import { getSellers } from '../api/references'
import type { Seller } from '../api/references'
import { useAuth } from '../auth/AuthContext'
import { ORDER_STATUSES } from '../types/order'
import type { CreateOrderInput, OrderListRow, OrderSource, OrderStatus, ShipmentType, ShippingOrder } from '../types/order'
import internetIcon from '../assets/internet.png'
import noInternetIcon from '../assets/no-internet.png'
import settingsIcon from '../assets/setting.png'
import userIcon from '../assets/user.png'
import OrderTable from './OrderTable'
import BulkOrdersDialog from './BulkOrdersDialog'
import IntegrationSettings from './IntegrationSettings'
import { PackageDimensionFields, ProductPicker, ProductQuantityField, ShippingAddressFields } from './ShipmentFields'
import { defaultPackageDimensions, draftShipmentType, shipmentTypeLabel } from '../utils/shipmentDraft'
import { formatOrderDate } from '../utils/formatOrderDate'
import backIcon from '../assets/back.png'

const ReferenceManager = lazy(() => import('./ReferenceManager'))
const AdminSellersPanel = lazy(() => import('./AdminSellersPanel'))
const AdminOrderEditForm = lazy(() => import('./AdminOrderEditForm'))
const FulfilmentPanel = lazy(() => import('./FulfilmentPanel'))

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
    productQuantity: 1,
    dimensions: defaultPackageDimensions,
  }
}

function orderIdFromHash(): string | null {
  const match = window.location.hash.match(/^#\/orders\/([^/]+)$/)
  return match ? decodeURIComponent(match[1]) : null
}

const liveConnectionWaitMs = 500
const shipmentRefreshDebounceMs = 120
const shipmentRefreshMaxWaitMs = 400
const dashboardPollMs = 3000
const labelEditMessage = 'This order cannot be edited because the shipping label has already been generated.'

function keepKnownLabel(current: ShippingOrder | null, updated: ShippingOrder): ShippingOrder {
  return current?.id === updated.id && current.shippingLabelGenerated && !updated.shippingLabelGenerated
    ? { ...updated, shippingLabelGenerated: true }
    : updated
}

export default function SellerDashboard() {
  // AuthContext -> Supply the signed-in identity and role used to display seller or Admin controls.
  const { user, role, getAccessToken, logout } = useAuth()
  const isAdmin = role === 'admin'
  const userId = user?.id
  const [orders, setOrders] = useState<OrderListRow[]>([])
  const [sellers, setSellers] = useState<Seller[]>([])
  const [sellersLoading, setSellersLoading] = useState(isAdmin)
  const [sellersReload, setSellersReload] = useState(0)
  const [activeSection, setActiveSection] = useState<'orders' | 'sellers' | 'carriers'>('orders')
  const [assignedSellerId, setAssignedSellerId] = useState('')
  const [replacement, setReplacement] = useState<{ orderId: string; sellerId: string; productId: string }>()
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
  const [ordersReload, setOrdersReload] = useState(0)
  const [detailLoading, setDetailLoading] = useState(Boolean(selectedId))
  const [detailReload, setDetailReload] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [bulkOpen, setBulkOpen] = useState<'import' | 'labels'>()
  const [bulkSelection, setBulkSelection] = useState<Set<string>>(new Set())
  const [bulkLabelOrders, setBulkLabelOrders] = useState<ShippingOrder[]>([])
  const [bulkQuotes, setBulkQuotes] = useState<Record<string, string>>({})
  const [bulkChecking, setBulkChecking] = useState(false)
  const [bulkError, setBulkError] = useState('')
  const [bulkReviewOnly, setBulkReviewOnly] = useState(false)
  const [bulkStatus, setBulkStatus] = useState<'checking' | 'available' | 'disabled' | 'unreachable'>('checking')
  const bulkAvailable = bulkStatus === 'available'
  const bulkStatusMessage = {
    checking: 'Checking whether bulk imports are available…',
    available: undefined,
    disabled: 'Bulk imports are disabled on this server. For local development, use the ShipHub LocalStack setup in the README.',
    unreachable: 'Could not check bulk import availability. Refresh the page and try again.',
  }[bulkStatus]
  const [webhookEnabled, setWebhookEnabled] = useState(false)
  const [integrationsOpen, setIntegrationsOpen] = useState(false)
  useEffect(() => {
    request<{ bulkJobs: boolean; outboundWebhooks: boolean }>('/api/v1/features').then(({ bulkJobs, outboundWebhooks }) => {
      setBulkStatus(bulkJobs ? 'available' : 'disabled')
      setWebhookEnabled(outboundWebhooks)
    }).catch(() => setBulkStatus('unreachable'))
  }, [])
  const selectedRows = orders.filter(({ id }) => bulkSelection.has(id))
  const refreshBulkOrders = useCallback(() => setOrdersReload((value) => value + 1), [])
  const [createOpen, setCreateOpen] = useState(false)
  const [createLoading, setCreateLoading] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [formErrors, setFormErrors] = useState<OrderFieldErrors>({})
  const [sellerLoadError, setSellerLoadError] = useState<string | null>(null)
  const [liveStatus, setLiveStatus] = useState<'connecting' | 'connected' | 'disconnected'>(
    () => getAccessToken() ? 'connecting' : 'disconnected',
  )
  const [orderReadsReady, setOrderReadsReady] = useState(() => !getAccessToken())
  const [adminActionLoading, setAdminActionLoading] = useState(false)
  const [editOrderOpen, setEditOrderOpen] = useState(false)
  const [searchText, setSearchText] = useState('')
  const [orderSearch, setOrderSearch] = useState('')
  const [orderStatusFilter, setOrderStatusFilter] = useState<OrderStatus>()
  const [shipmentTypeFilter, setShipmentTypeFilter] = useState<ShipmentType>()
  const [orderSource, setOrderSource] = useState<OrderSource>()
  const filtered = Boolean(orderSearch || orderStatusFilter || shipmentTypeFilter || orderSource)
  const [form, setForm] = useState<CreateOrderInput>(emptyOrderForm)
  const draftType = draftShipmentType(form)
  const [availability, setAvailability] = useState<{ tone: 'ok' | 'error'; text: string }>()
  const [checkingAvailability, setCheckingAvailability] = useState(false)
  const availabilityRequest = useRef(0)
  const pendingCreatedOrders = useRef(new Map<string, ShippingOrder>())
  const submissionKey = useRef<string | null>(null)
  const activeSellers = useMemo(() => sellers.filter((seller) => seller.isActive === true), [sellers])

  const refreshLiveOrders = useEffectEvent((changedOrderIds?: ReadonlySet<string>) => {
    setOrdersReload((value) => value + 1)
    if (selectedId && (!changedOrderIds || changedOrderIds.has(selectedId))) {
      setDetailReload((value) => value + 1)
    }
  })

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
            errorMessage(cause, 'Unable to load seller accounts.'),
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
      setEditOrderOpen(false)
      setDetailError(null)
      setDetailLoading(Boolean(id))
    }
    window.addEventListener('hashchange', syncRoute)
    return () => window.removeEventListener('hashchange', syncRoute)
  }, [])

  useEffect(() => {
    if (!orderReadsReady) return
    let active = true
    const resultRequest = filtered
      ? fetchOrderSearch(orderSearch, page, 10, orderStatusFilter, shipmentTypeFilter, orderSource)
      : isAdmin ? getOrders(page, 10, '', ordersReload) : getDashboardOrders(page, 10)
    resultRequest
      .then((result) => {
        if (active) {
          const resultIds = new Set(result.data.map((order) => order.id))
          const newOrders =
            page === 1 && !filtered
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
            errorMessage(cause, 'Unable to load orders.'),
          )
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [orderSearch, orderStatusFilter, shipmentTypeFilter, orderSource, filtered, isAdmin, orderReadsReady, ordersReload, page])

  useEffect(() => {
    if (activeSection !== 'orders') return
    const refresh = () => {
      if (document.visibilityState === 'visible') refreshLiveOrders()
    }
    const id = window.setInterval(refresh, liveStatus === 'connected' ? 15000 : dashboardPollMs)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [activeSection, isAdmin, selectedId, filtered, liveStatus])

  useEffect(() => {
    if (!orderReadsReady || !selectedId) return

    let active = true
    getOrder(selectedId, detailReload)
      .then((order) => {
        if (active) {
          setSelectedOrder((current) => keepKnownLabel(current, order))
          setDetailError(null)
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setSelectedOrder(null)
          setDetailError(
            errorMessage(cause, 'Unable to load this order.'),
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
    const token = getAccessToken()
    if (!token) return
    const socketBaseUrl = (import.meta.env.VITE_API_BASE_URL || window.location.origin).replace(/\/api\/v1\/?$/, '')
    const socket = io(socketBaseUrl, {
      auth: { token },
      reconnection: true,
      transports: ['websocket'],
    })
    let needsCatchUp = false
    let shipmentRefreshTimer: number | undefined
    let shipmentBurstStartedAt: number | undefined
    const changedOrderIds = new Set<string>()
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
        window.clearTimeout(shipmentRefreshTimer)
        shipmentBurstStartedAt = undefined
        changedOrderIds.clear()
        refreshLiveOrders()
      }
    })
    socket.on('bulk:progress', ({ jobId }: { jobId: string }) => window.dispatchEvent(new CustomEvent('shiphub:bulk-progress', { detail: jobId })))
    socket.on('disconnect', handleOffline)
    socket.on('connect_error', handleOffline)
    // Tracking Step 06B.1 -> Refresh the dashboard or selected order when its shipment notification arrives.
    socket.on('shipment:status', (event: { orderId?: string }) => {
      if (event.orderId) changedOrderIds.add(event.orderId)
      const now = performance.now()
      shipmentBurstStartedAt ??= now
      const remaining = shipmentRefreshMaxWaitMs - (now - shipmentBurstStartedAt)
      window.clearTimeout(shipmentRefreshTimer)
      shipmentRefreshTimer = window.setTimeout(() => {
        refreshLiveOrders(changedOrderIds)
        changedOrderIds.clear()
        shipmentBurstStartedAt = undefined
      }, Math.min(shipmentRefreshDebounceMs, Math.max(0, remaining)))
    })
    return () => {
      window.clearTimeout(fallback)
      window.clearTimeout(shipmentRefreshTimer)
      socket.removeAllListeners()
      socket.disconnect()
    }
  }, [getAccessToken, userId])

  async function checkBulkRates(reviewOnly: boolean) {
    setBulkChecking(true)
    setBulkError('')
    try {
      const result = await Promise.all(selectedRows.map(({ id }) => getOrder(id)))
      const review = reviewOnly ? await Promise.all(result.map(async (order) => {
        if (order.shippingLabelGenerated || order.status !== 'Pending') return [order.id, '']
        try {
          const { rates } = await getCarrierRates(order.id, order.dimensions ?? order.selectedRate?.dimensions ?? defaultPackageDimensions)
          return [order.id, rates.length ? `${rates.length} eligible services` : 'No eligible services']
        } catch (cause) {
          return [order.id, errorMessage(cause, 'Could not check rates for this order.')]
        }
      })) : []
      setBulkQuotes(Object.fromEntries(review))
      setBulkLabelOrders(result)
      setBulkReviewOnly(reviewOnly)
      setBulkOpen('labels')
    } catch (cause) {
      setBulkError(errorMessage(cause, 'Could not check these orders.'))
    } finally {
      setBulkChecking(false)
    }
  }

  const openOrder = useCallback((id: string) => {
    window.location.hash = `/orders/${encodeURIComponent(id)}`
  }, [])

  const showOrders = () => {
    setActiveSection('orders')
    window.location.hash = '/'
  }

  const refreshSellers = useCallback(() => {
    setSellersLoading(true)
    setSellerLoadError(null)
    setSellersReload((revision) => revision + 1)
  }, [])

  const applyOrderUpdate = useCallback((updated: ShippingOrder) => {
    setSelectedOrder((current) => current?.id === updated.id ? keepKnownLabel(current, updated) : current)
    if (!isAdmin) return
    setOrders((current) => {
      const index = current.findIndex((order) => order.id === updated.id)
      return index < 0 ? current : current.with(index, updated)
    })
  }, [isAdmin])

  const markLabelGenerated = useCallback((orderId: string) => {
    setSelectedOrder((current) => current?.id === orderId && !current.shippingLabelGenerated
      ? { ...current, shippingLabelGenerated: true } : current)
  }, [])

  const canEditOrder = selectedOrder?.status === 'Pending' && !selectedOrder.shippingLabelGenerated

  // Order Update Step 05 -> Merge the saved order into the dashboard and close the editor.
  const finishOrderEdit = useCallback((updated: ShippingOrder) => {
    applyOrderUpdate(updated)
    setEditOrderOpen(false)
    toast.success('Order updated.')
  }, [applyOrderUpdate])

  const cancelOrderEdit = useCallback(() => setEditOrderOpen(false), [])

  const replacementProductId = replacement && replacement.orderId === selectedOrder?.id &&
    replacement.sellerId === assignedSellerId ? replacement.productId : undefined

  const assignSelectedOrder = async () => {
    if (!selectedOrder || !assignedSellerId) return
    setAdminActionLoading(true)
    setDetailError(null)
    try {
      const updated = await assignOrder(selectedOrder.id, assignedSellerId, replacementProductId)
      applyOrderUpdate(updated)
      toast.success('Order assignment updated.')
    } catch (cause) {
      setDetailError(errorMessage(cause, 'Unable to assign this order.'))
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
      setDetailError(errorMessage(cause, 'Unable to delete this order.'))
    } finally {
      setAdminActionLoading(false)
    }
  }

  const changeOrderStatus = async (status: OrderStatus) => {
    if (!selectedOrder || status === selectedOrder.status) return
    // Cancellation Step 01 -> Ask the Admin to confirm before submitting GraphQL updateOrderStatus.
    if (status === 'Cancelled' && !window.confirm(`Cancel order ${selectedOrder.orderNumber}?`)) return
    setAdminActionLoading(true)
    setDetailError(null)
    try {
      // Cancellation Step 05 -> Apply the status returned by the mutation or show its error in the detail view.
      const updated = await updateOrderStatusRequest(selectedOrder.id, status)
      applyOrderUpdate(updated)
    } catch (cause) {
      setDetailError(errorMessage(cause, 'Unable to update order status.'))
    } finally {
      setAdminActionLoading(false)
    }
  }

  const updateForm = (changes: Partial<CreateOrderInput>) => {
    availabilityRequest.current++
    setAvailability(undefined)
    setCheckingAvailability(false)
    setForm((current) => ({ ...current, ...changes }))
    setFormErrors((current) => {
      const changedFields = Object.keys(changes) as (keyof CreateOrderInput)[]
      if (!changedFields.some((field) => Object.hasOwn(current, field))) return current
      const next = { ...current }
      for (const field of changedFields) {
        delete next[field]
      }
      return next
    })
    submissionKey.current = null
  }

  function applySearch(text: string) {
    const query = text.trim()
    if (!query && !orderSearch && page === 1) return
    setError(null)
    setLoading(true)
    if (query === orderSearch && page === 1) setOrdersReload((value) => value + 1)
    setOrderSearch(query)
    setPage(1)
  }

  async function checkDraftAvailability() {
    if (!draftType || !form.senderAddress || !form.receiverAddress || !form.dimensions) {
      setAvailability({ tone: 'error', text: 'Enter both addresses and package dimensions first.' })
      return
    }
    const version = ++availabilityRequest.current
    setCheckingAvailability(true)
    setAvailability(undefined)
    try {
      const { services, unavailableCarriers } = await request<{
        services: { carrierName: string; serviceName: string }[]
        unavailableCarriers: { reason: string }[]
      }>('/api/v1/service-availability', {
        method: 'POST',
        body: JSON.stringify({
          origin: form.senderAddress.city, destination: form.receiverAddress.city,
          senderCountryCode: form.senderAddress.countryCode, receiverCountryCode: form.receiverAddress.countryCode,
          originPostalCode: form.senderAddress.postalCode || undefined, destinationPostalCode: form.receiverAddress.postalCode || undefined,
          ...(isAdmin ? { sellerId: assignedSellerId } : {}),
          productId: form.productId, productQuantity: form.productQuantity, ...(draftType === 'INTERNATIONAL' ? { customs: form.customs } : {}),
          dimensions: form.dimensions, weightKg: form.weightKg, packageCount: form.packageCount, shipmentType: draftType,
        }),
      })
      if (version !== availabilityRequest.current) return
      const reasons: Record<string, string> = {
        unsupported_origin: 'Unsupported origin.', unsupported_destination: 'Unsupported destination.',
        unsupported_shipment_type: 'Unsupported shipment type.', unsupported_weight: 'The package exceeds the maximum weight.',
        unsupported_dimensions: 'The package exceeds the maximum dimensions.', unavailable: 'A carrier is temporarily unavailable.',
        customs_details_required: 'The carrier requires customs details.',
      }
      const explanations = [...new Set(unavailableCarriers.flatMap(({ reason }) => reasons[reason] ? [reasons[reason]] : []))]
      setAvailability(services.length
        ? { tone: 'ok', text: [...new Set(services.map(({ carrierName, serviceName }) => `${carrierName} · ${serviceName}`))].join('; ') }
        : { tone: 'error', text: explanations.join(' ') || 'No eligible carrier services.' })
    } catch (cause) {
      if (version === availabilityRequest.current) setAvailability({ tone: 'error', text: errorMessage(cause, 'Could not check service availability.') })
    } finally {
      if (version === availabilityRequest.current) setCheckingAvailability(false)
    }
  }

  // Order Step 01 -> Submitting the create form runs this handler. The submit button is disabled while createLoading is true.
  const submitOrder = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setCreateError(null)
    // Order Step 02 -> Report field errors locally and require an active seller selection for an Admin submission.
    const validationErrors = validateOrderForm(form)
    setFormErrors(validationErrors)
    if (isAdmin && !assignedSellerId) {
      setCreateError('Please select an active seller before creating the order.')
      return
    }
    if (Object.keys(validationErrors).length > 0) return

    setCreateLoading(true)

    try {
      // Order Step 03 -> Generate one UUID for this submission and retain it for a manual retry while the draft stays mounted.
      submissionKey.current ??= crypto.randomUUID()
      // Order Step 04A -> Pass the UUID and validated draft to the GraphQL client.
      const order = await createOrderRequest(
        form,
        submissionKey.current,
        isAdmin ? assignedSellerId : undefined,
      )
      // Order Step 16A.3 -> Track the returned ID while the dashboard catches up and show the new order in the unfiltered list.
      pendingCreatedOrders.current.set(order.id, order)
      if (!filtered) {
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
      // Order Step 16A.4 -> Reset the successful draft and release its key for the next order.
      setForm(emptyOrderForm())
      submissionKey.current = null

      toast.success(`Order ${order.orderNumber} created successfully.`);

    } catch (cause: unknown) {
      // Order Failure -> Display validation or request errors. An unchanged draft retains its key even if the response was lost.
      setFormErrors(fieldErrorsFor(cause, Object.keys(form) as (keyof CreateOrderInput)[]))
      if (cause instanceof ApiError && cause.code === 'SELLER_ACCOUNT_INACTIVE') {
        setCreateError(
          'Unable to create order: the selected seller account is inactive. Reactivate the seller in the Sellers tab, then try again.',
        )
      } else {
        setCreateError(
          errorMessage(cause, 'Unable to create order.'),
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
            onClick={showOrders}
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
          <button
            className={activeSection === 'carriers' ? 'active' : ''}
            aria-current={activeSection === 'carriers' ? 'page' : undefined}
            onClick={() => setActiveSection('carriers')}
            type="button"
          >
            Carriers
          </button>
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
              src={isAdmin ? settingsIcon : userIcon}
              alt={isAdmin ? 'Admin settings' : 'Seller account'}
              title={isAdmin ? 'Admin' : 'Seller'}
            />
            <span className="account-label">{user?.name}</span>
          </span>
          {!isAdmin && <button className="secondary-button" type="button" onClick={() => setIntegrationsOpen(true)}>Integrations</button>}
          <button className="secondary-button" type="button" onClick={logout}>
            Sign out
          </button>
        </div>
      </header>

      <main className="page-content">
        {activeSection === 'sellers' && isAdmin ? (
          <ErrorBoundary key={"seller-accounts"} title="Seller accounts could not load.">
            <Suspense fallback={<p className="message" role="status">Loading seller accounts…</p>}>
              <AdminSellersPanel
                onRefresh={refreshSellers}
                onSellerChange={setSellers}
              />
            </Suspense>
          </ErrorBoundary>
        ) : activeSection === 'carriers' ? (
          <ErrorBoundary key={"carriers"} title="Carriers could not load.">
            <Suspense fallback={<p className="message" role="status">Loading carriers…</p>}>
              <ReferenceManager kind={isAdmin ? 'carriers' : 'permitted'} />
            </Suspense>
          </ErrorBoundary>
        ) : selectedId ? (
          <section aria-labelledby="detail-heading">
            <button className="back-button" onClick={showOrders} type="button">
              <img src={backIcon} alt="" width={16} height={16} />
              All orders
            </button>
            {detailLoading && <p className="message">Loading order details…</p>}
            {detailError && (
              <ErrorMessage message={detailError} onRetry={() => {
                setDetailLoading(true)
                setDetailError(null)
                setDetailReload((attempt) => attempt + 1)
              }} />
            )}
            {selectedOrder && (
              <>
                <div className="detail-heading">
                  <div>
                    <p className="eyebrow">{selectedOrder.orderNumber}</p>
                    <h1 id="detail-heading">Order details</h1>
                  </div>
                  <span className={`status status-${selectedOrder.status === 'Pending' && selectedOrder.shippingLabelGenerated
                    ? 'labelcreated' : selectedOrder.status.toLowerCase().replace(' ', '-')}`}>
                    {selectedOrder.status === 'Pending' && selectedOrder.shippingLabelGenerated ? 'Label Created' : selectedOrder.status}
                  </span>
                </div>
                <div className="detail-card">
                  <div className="route-panel">
                    <div>
                      <span className="field-label">From</span>
                      <strong>{selectedOrder.origin}{selectedOrder.senderCountryCode && `, ${selectedOrder.senderCountryCode}`}</strong>
                      {selectedOrder.senderAddress && <span>{[selectedOrder.senderAddress.name, selectedOrder.senderAddress.street,
                        selectedOrder.senderAddress.region, selectedOrder.senderAddress.postalCode].filter(Boolean).join(', ')}</span>}
                    </div>
                    <span className="route-arrow" aria-hidden="true">→</span>
                    <div>
                      <span className="field-label">To</span>
                      <strong>{selectedOrder.destination}{selectedOrder.receiverCountryCode && `, ${selectedOrder.receiverCountryCode}`}</strong>
                      {selectedOrder.receiverAddress && <span>{[selectedOrder.receiverAddress.name, selectedOrder.receiverAddress.street,
                        selectedOrder.receiverAddress.region, selectedOrder.receiverAddress.postalCode].filter(Boolean).join(', ')}</span>}
                    </div>
                  </div>
                  <dl className="detail-grid">
                    <div><dt>Shipment type</dt><dd>{shipmentTypeLabel(selectedOrder.shipmentType)}</dd></div>
                    {selectedOrder.productName && <div><dt>Product</dt><dd>{selectedOrder.productName}{selectedOrder.productQuantity ? ` × ${selectedOrder.productQuantity}` : ''}</dd></div>}
                    {selectedOrder.customs && <div><dt>Declared value</dt><dd>{selectedOrder.customs.declaredValue} {selectedOrder.customs.currency}</dd></div>}
                    <div><dt>Customer</dt><dd>{selectedOrder.customerName}</dd></div>
                    {selectedOrder.productCategory && <div><dt>Product category</dt><dd>{selectedOrder.productCategory}</dd></div>}
                    <div><dt>Shipment date</dt><dd>{formatOrderDate(selectedOrder.shipmentDate)}</dd></div>
                    <div><dt>Estimated delivery</dt><dd>{formatOrderDate(selectedOrder.estimatedDelivery)}</dd></div>
                    <div><dt>Packages</dt><dd>{selectedOrder.packageCount}</dd></div>
                    <div><dt>Total weight</dt><dd>{selectedOrder.weightKg} kg</dd></div>
                    <div><dt>Created</dt><dd>{formatOrderDate(selectedOrder.createdAt.slice(0, 10))}</dd></div>
                  </dl>
                </div>
                <div className="admin-order-actions">
                  {isAdmin && (
                    <label>
                      Order status
                      <select
                        value={selectedOrder.status}
                        disabled={adminActionLoading || selectedOrder.status === 'Cancelled'}
                        onChange={(event) => {
                          const status = ORDER_STATUSES.find(
                            (candidate) => candidate === event.target.value,
                          )
                          if (status) void changeOrderStatus(status)
                        }}
                      >
                        {ORDER_STATUSES.map((status) => (
                          <option
                            key={status}
                            value={status}
                            disabled={status === 'Cancelled' && selectedOrder.status !== 'Cancelled' && !canEditOrder}
                          >
                            {status}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <button
                    className="secondary-button"
                    type="button"
                    disabled={!canEditOrder}
                    aria-describedby={selectedOrder.shippingLabelGenerated ? 'order-edit-lock' : undefined}
                    onClick={() => setEditOrderOpen((open) => !open)}
                  >
                    {editOrderOpen && canEditOrder ? 'Cancel edit' : 'Edit order'}
                  </button>
                  {isAdmin && (
                    <>
                      <label>
                        Assigned seller
                        <select
                          value={assignedSellerId}
                          disabled={adminActionLoading || sellers.length === 0}
                          onChange={(event) => setAssignedSellerId(event.target.value)}
                        >
                          {sellers.map((seller) => (
                            <option key={seller.id} value={seller.id}>
                              {seller.name} ({seller.email})
                            </option>
                          ))}
                        </select>
                      </label>
                      {selectedOrder.productId && canEditOrder && !selectedOrder.selectedRate &&
                        assignedSellerId && assignedSellerId !== selectedOrder.sellerId && (
                          <ProductPicker key={`${selectedOrder.id}:${assignedSellerId}`} sellerId={assignedSellerId}
                            value={replacementProductId} onChange={(productId) =>
                              setReplacement({ orderId: selectedOrder.id, sellerId: assignedSellerId, productId })} />
                        )}
                      <button
                        className="secondary-button"
                        type="button"
                        disabled={
                          adminActionLoading ||
                          selectedOrder.status !== 'Pending' || Boolean(selectedOrder.selectedRate) ||
                          (Boolean(selectedOrder.productId) && !replacementProductId) ||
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
                        disabled={adminActionLoading || selectedOrder.status !== 'Pending' || Boolean(selectedOrder.selectedRate)}
                        onClick={() => void removeSelectedOrder()}
                      >
                        Delete order
                      </button>
                    </>
                  )}
                </div>
                {selectedOrder.shippingLabelGenerated && (
                  <p id="order-edit-lock" className="message" role="status">{labelEditMessage}</p>
                )}
                {canEditOrder && editOrderOpen && (
                  <ErrorBoundary key={selectedOrder.id} title="The order editor could not load.">
                    <Suspense fallback={<p className="message" role="status">Loading order editor…</p>}>
                      <AdminOrderEditForm
                        key={selectedOrder.id}
                        order={selectedOrder}
                        onCancel={cancelOrderEdit}
                        onUpdated={finishOrderEdit}
                        onLabelGenerated={markLabelGenerated}
                      />
                    </Suspense>
                  </ErrorBoundary>
                )}
                <ErrorBoundary key={selectedOrder.id} title="Shipment fulfilment could not load.">
                  <Suspense fallback={<p className="message" role="status">Loading shipment fulfilment…</p>}>
                    <FulfilmentPanel
                      key={selectedOrder.id}
                      order={selectedOrder}
                      trackingRevision={detailReload}
                      onOrderUpdated={applyOrderUpdate}
                      onLabelGenerated={markLabelGenerated}
                    />
                  </Suspense>
                </ErrorBoundary>
              </>
            )}
          </section>
        ) : (
          <section aria-labelledby="orders-heading">
            <div className="page-heading">
              <div>
                <h1 id="orders-heading">Shipping orders</h1>
              </div>
              <div className="order-count">
                <strong>{pagination.totalRecords}</strong>
                <span>{filtered ? 'matching orders' : 'total orders'}</span>
              </div>
            </div>
            <div className="orders-toolbar">
              <form className="order-search" role="search" onSubmit={(event) => {
                event.preventDefault()
                applySearch(searchText)
              }}>
                {/* <label htmlFor="customer-search">Search by customer or product</label> */}
                <div className="search-controls">
                  <input
                    id="customer-search"
                    type="search"
                    maxLength={120}
                    placeholder="Enter customer or product name"
                    value={searchText}
                    onChange={(event) => setSearchText(event.target.value)}
                  />
                  <button className="secondary-button" type="submit">
                    Search
                  </button>
                  {searchText && (
                    <button
                      className="secondary-button"
                      type="button"
                      onClick={() => setSearchText('')}
                    >
                      Clear
                    </button>
                  )}
                </div>
              </form>
              <div className="order-status-filter">
                {/* <label htmlFor="order-status-filter">Order status</label> */}
                <select
                  id="order-status-filter"
                  value={orderStatusFilter ?? ''}
                  onChange={(event) => {
                    // Order Filter Step 01 -> Apply the selected status and return to the first page.
                    setOrderStatusFilter(ORDER_STATUSES.find((status) => status === event.target.value))
                    setPage(1)
                    setError(null)
                    setLoading(true)
                  }}
                >
                  <option value="">All statuses</option>
                  {ORDER_STATUSES.map((status) => <option key={status} value={status}>{status}</option>)}
                </select>
              </div>
              <div className="order-status-filter">
                <select aria-label="Shipment type" value={shipmentTypeFilter ?? ''} onChange={(event) => {
                  // Order Filter Step 01 -> Apply the shipment type to GET /api/v1/search/orders and reset pagination.
                  setShipmentTypeFilter((event.target.value || undefined) as ShipmentType | undefined)
                  setPage(1)
                  setError(null)
                  setLoading(true)
                }}>
                  <option value="">All Shipments</option>
                  <option value="DOMESTIC">Domestic</option>
                  <option value="INTERNATIONAL">International</option>
                </select>
              </div>
              <div className="order-status-filter">
                <select aria-label="Order source" value={orderSource ?? ''} onChange={(event) => {
                  setOrderSource((event.target.value || undefined) as OrderSource | undefined)
                  setPage(1)
                }}>
                  <option value="">All sources</option><option value="manual">Manual</option>
                  <option value="import">File import</option><option value="external">External API</option>
                </select>
              </div>
              <div className="create-order-container">
                <button
                  className="create-button"
                  type="button"
                  disabled={
                    createLoading ||
                    (isAdmin && activeSellers.length === 0)
                  }
                  onClick={() => {
                    setCreateOpen((open) => !open)
                    setCreateError(null)
                  }}
                >
                  {createOpen ? 'Cancel' : 'Create order'}
                </button>
                <button className="secondary-button" type="button" onClick={() => setBulkOpen('import')}>Import orders</button>
              </div>
            </div>

            {isAdmin && sellerLoadError && (
              <ErrorMessage message={sellerLoadError} onRetry={refreshSellers} retryLabel="Retry seller accounts" />
            )}
            {isAdmin &&
              !sellersLoading &&
              !sellerLoadError &&
              activeSellers.length === 0 && (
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
              <form className="order-create-form" onSubmit={submitOrder}
                onInvalid={() => setCreateError('Check the required order, address and package fields.')}>
                <h2>Create Order</h2>
                <section className="order-form-card" aria-labelledby="create-order-details">
                  <h3 id="create-order-details">Order Details</h3>
                  <div className="form-grid order-details-grid" data-admin={isAdmin}>
                    {isAdmin && (
                      <label htmlFor="order-seller">
                        <span>Seller<span className="order-field-required" aria-hidden="true"> *</span></span>
                        <select id="order-seller" required value={assignedSellerId} onChange={(event) => {
                          setAssignedSellerId(event.target.value)
                          updateForm({ productId: undefined })
                        }}>
                          <option value="" disabled>Select an active seller</option>
                          {activeSellers.map((seller) => (
                            <option key={seller.id} value={seller.id}>{seller.name} ({seller.email})</option>
                          ))}
                        </select>
                      </label>
                    )}
                    <ProductPicker key={isAdmin ? assignedSellerId : user?.sellerId} compact
                      sellerId={isAdmin ? assignedSellerId : user?.sellerId ?? undefined} value={form.productId}
                      onChange={(productId) => updateForm({ productId })} />
                    <label htmlFor="order-shipment-date">
                      <span>Shipment date<span className="order-field-required" aria-hidden="true"> *</span></span>
                      <input id="order-shipment-date" required type="date" value={form.shipmentDate}
                        aria-invalid={Boolean(formErrors.shipmentDate)}
                        aria-describedby={formErrors.shipmentDate ? 'shipment-date-error' : undefined}
                        onChange={(event) => updateForm({ shipmentDate: event.target.value })} />
                      {formErrors.shipmentDate && <span className="field-error" id="shipment-date-error">{formErrors.shipmentDate}</span>}
                    </label>
                    <div className="order-shipment-type">
                      <span id="create-shipment-type">Shipment type</span>
                      <div className="order-shipment-options" role="status" aria-labelledby="create-shipment-type">
                        {(['DOMESTIC', 'INTERNATIONAL'] as const).map((type) => {
                          const active = draftType === type
                          return <span key={type} data-active={active} aria-hidden={!active}>
                            {shipmentTypeLabel(type)}
                          </span>
                        })}
                        {!draftType && <span className="order-type-announcement">Enter both country codes to determine the shipment type.</span>}
                      </div>
                    </div>
                  </div>
                  <div className="form-grid order-details-grid order-details-secondary">
                    <label htmlFor="order-customer-name">
                      <span>Customer name<span className="order-field-required" aria-hidden="true"> *</span></span>
                      <input id="order-customer-name" required maxLength={120} value={form.customerName}
                        aria-invalid={Boolean(formErrors.customerName)}
                        aria-describedby={formErrors.customerName ? 'customer-name-error' : undefined}
                        onChange={(event) => updateForm({ customerName: event.target.value })} />
                      {formErrors.customerName && <span className="field-error" id="customer-name-error">{formErrors.customerName}</span>}
                    </label>
                    <ProductQuantityField form={form} onChange={updateForm} requiredMark />
                    <label htmlFor="order-estimated-delivery">
                      <span>Estimated delivery<span className="order-field-required" aria-hidden="true"> *</span></span>
                      <input id="order-estimated-delivery" required type="date" min={form.shipmentDate}
                        value={form.estimatedDelivery} aria-invalid={Boolean(formErrors.estimatedDelivery)}
                        aria-describedby={formErrors.estimatedDelivery ? 'estimated-delivery-error' : undefined}
                        onChange={(event) => updateForm({ estimatedDelivery: event.target.value })} />
                      {formErrors.estimatedDelivery && <span className="field-error" id="estimated-delivery-error">{formErrors.estimatedDelivery}</span>}
                    </label>
                  </div>
                </section>

                <section className="order-form-card" aria-labelledby="create-shipping-addresses">
                  <h3 id="create-shipping-addresses">Shipping Addresses</h3>
                  <div className="order-address-grid">
                    <ShippingAddressFields form={form} onChange={updateForm} cards />
                  </div>
                </section>

                <section className="order-form-card" aria-labelledby="create-package-details">
                  <h3 id="create-package-details">Package Details</h3>
                  <div className="form-grid order-package-grid">
                    <div className="order-package-count">
                      <label htmlFor="order-package-count">
                        <span>Packages<span className="order-field-required" aria-hidden="true"> *</span></span>
                      </label>
                      <div className="order-package-stepper">
                        <button type="button" aria-label="Decrease package count" disabled={form.packageCount <= 1}
                          onClick={() => updateForm({ packageCount: Math.max(1, form.packageCount - 1) })}>−</button>
                        <input id="order-package-count" required type="number" min="1" step="1" value={form.packageCount}
                          aria-invalid={Boolean(formErrors.packageCount)}
                          aria-describedby={formErrors.packageCount ? 'package-count-error' : undefined}
                          onChange={(event) => updateForm({ packageCount: Number(event.target.value) })} />
                        <button type="button" aria-label="Increase package count"
                          onClick={() => updateForm({ packageCount: form.packageCount + 1 })}>+</button>
                      </div>
                      {formErrors.packageCount && <span className="field-error" id="package-count-error">{formErrors.packageCount}</span>}
                    </div>
                    <label htmlFor="order-weight">
                      <span>Total weight (kg)<span className="order-field-required" aria-hidden="true"> *</span></span>
                      <input id="order-weight" required type="number" min="0.01" step="0.01" value={form.weightKg}
                        aria-invalid={Boolean(formErrors.weightKg)}
                        aria-describedby={formErrors.weightKg ? 'weight-error' : undefined}
                        onChange={(event) => updateForm({ weightKg: Number(event.target.value) })} />
                      {formErrors.weightKg && <span className="field-error" id="weight-error">{formErrors.weightKg}</span>}
                    </label>
                    <PackageDimensionFields form={form} onChange={updateForm} requiredMark />
                  </div>
                </section>

                <ErrorMessage message={createError} />
                {availability?.tone === 'error' && <ErrorMessage message={availability.text} />}
                {availability?.tone === 'ok' && <p role="status">{availability.text}</p>}
                <div className="form-actions">
                  <button className="secondary-button" type="button" disabled={createLoading} onClick={() => {
                    setCreateOpen(false)
                    setCreateError(null)
                  }}>Cancel</button>
                  <button className="secondary-button" type="button" disabled={checkingAvailability || createLoading}
                    onClick={() => void checkDraftAvailability()}>{checkingAvailability ? 'Checking…' : 'Check service availability'}</button>
                  <button className="create-button" type="submit" disabled={createLoading}>
                    {createLoading ? 'Creating…' : 'Create order'}
                  </button>
                </div>
              </form>
            )}

            {loading && <p className="message" role="status">Loading orders…</p>}
            {error && (
              <ErrorMessage message={error} onRetry={() => {
                setLoading(true)
                setError(null)
                setOrdersReload((attempt) => attempt + 1)
              }} />
            )}
            {!loading && !error && orders.length === 0 && (
              <div className="message">
                {orderSearch
                  ? `No orders found for "${orderSearch}".`
                  : orderStatusFilter ? `No orders with status ${orderStatusFilter}.` : 'No shipping orders yet.'}
                {!filtered &&
                  isAdmin &&
                  activeSellers.length > 0 && (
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
            {bulkError && <ErrorMessage message={bulkError} />}
            {bulkAvailable && !isAdmin && selectedRows.length > 0 && <div className="orders-toolbar">
              <span>{selectedRows.length} selected on this page</span>
              {(['Generate labels', 'Check rates'] as const).map((action) => <button key={action} type="button" className="secondary-button"
                disabled={bulkChecking} onClick={() => checkBulkRates(action === 'Check rates')}>{action}</button>)}
            </div>}
            {!loading && !error && orders.length > 0 && (
              <OrderTable orders={orders} showShipment={!isAdmin} showProduct={Boolean(orderSearch)} onOpen={openOrder}
                selection={bulkAvailable && !isAdmin ? {
                  selected: bulkSelection,
                  toggle: (id) => setBulkSelection((previous) => {
                    const next = new Set(previous)
                    if (next.has(id)) next.delete(id)
                    else next.add(id)
                    return next
                  }),
                  togglePage: () => setBulkSelection((previous) => {
                    const next = new Set(previous)
                    const all = orders.every(({ id }) => next.has(id))
                    for (const { id } of orders) {
                      if (all) next.delete(id)
                      else next.add(id)
                    }
                    return next
                  }),
                } : undefined} />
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
      <BulkOrdersDialog kind="import" open={bulkOpen === 'import'} orders={[]} sellers={isAdmin ? activeSellers : undefined}
        unavailableMessage={bulkStatusMessage} onClose={() => setBulkOpen(undefined)} onChanged={refreshBulkOrders} />
      {bulkAvailable && <BulkOrdersDialog kind="labels" open={bulkOpen === 'labels'} orders={bulkLabelOrders} reviewOnly={bulkReviewOnly}
        rateResults={bulkQuotes} onClose={() => setBulkOpen(undefined)} onChanged={refreshBulkOrders} />}
        {integrationsOpen && <IntegrationSettings webhookEnabled={webhookEnabled} onClose={() => setIntegrationsOpen(false)} />}
        <ToastContainer />
    </div>
  )
}
