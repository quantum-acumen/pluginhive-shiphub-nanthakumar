import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'react-toastify'
import { assignOrder, deleteOrder, getDashboardOrders, getOrder, getOrders, searchOrders as fetchOrderSearch,
  updateOrderStatus as updateOrderStatusRequest } from '../api/orders'
import { errorMessage } from '../utils/errorHandler'
import type { OrderFilters, OrderListRow, OrderStatus, ShippingOrder } from '../types/order'
import { useDashboardLiveUpdates } from './useDashboardLiveUpdates'

interface DashboardOrdersOptions {
  isAdmin: boolean
  ordersActive: boolean
  getAccessToken: () => string | null
  userId: string | undefined
  showOrders: () => void
}

function orderIdFromHash(): string | null {
  const match = window.location.hash.match(/^#\/orders\/([^/]+)$/)
  if (!match) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return null
  }
}

function keepKnownLabel(current: ShippingOrder | null, updated: ShippingOrder): ShippingOrder {
  return current?.id === updated.id && current.shippingLabelGenerated && !updated.shippingLabelGenerated
    ? { ...updated, shippingLabelGenerated: true }
    : updated
}

export function useDashboardOrders({
  isAdmin, ordersActive, getAccessToken, userId, showOrders,
}: DashboardOrdersOptions) {
  const [orders, setOrders] = useState<OrderListRow[]>([])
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
  const [adminActionLoading, setAdminActionLoading] = useState(false)
  const [editOrderOpen, setEditOrderOpen] = useState(false)
  const [searchText, setSearchText] = useState('')
  const [orderSearch, setOrderSearch] = useState('')
  const [filters, setFilters] = useState<OrderFilters>({})
  const filtered = Boolean(orderSearch || Object.values(filters).some(Boolean))
  const pendingCreatedOrders = useRef(new Map<string, ShippingOrder>())

  const refreshOrders = useCallback(() => setOrdersReload((revision) => revision + 1), [])
  const { liveStatus, orderReadsReady } = useDashboardLiveUpdates({
    getAccessToken, userId, pollingEnabled: ordersActive, selectedId,
    onRefresh(changedOrderIds) {
      if (!ordersActive) return
      if (!selectedId) refreshOrders()
      else if (!changedOrderIds || changedOrderIds.has(selectedId)) {
        setDetailReload((revision) => revision + 1)
      }
    },
  })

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
    if (!ordersActive || selectedId || !orderReadsReady) return
    let active = true
    const resultRequest = filtered
      ? fetchOrderSearch(orderSearch, page, 10, filters, ordersReload)
      : isAdmin ? getOrders(page, 10, '', ordersReload) : getDashboardOrders(page, 10, ordersReload)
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
  }, [orderSearch, filters, filtered, isAdmin, orderReadsReady, ordersActive, ordersReload, page, selectedId])

  useEffect(() => {
    if (!ordersActive || !orderReadsReady || !selectedId) return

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
  }, [detailReload, orderReadsReady, ordersActive, selectedId])

  const openOrder = useCallback((id: string) => {
    window.location.hash = `/orders/${encodeURIComponent(id)}`
  }, [])

  function applySearch(text: string) {
    const query = text.trim()
    if (!query && !orderSearch && page === 1) return
    setError(null)
    setLoading(true)
    if (query === orderSearch && page === 1) setOrdersReload((value) => value + 1)
    setOrderSearch(query)
    setPage(1)
  }

  function retryOrders() {
    setLoading(true)
    setError(null)
    refreshOrders()
  }

  function retryDetail() {
    setDetailLoading(true)
    setDetailError(null)
    setDetailReload((revision) => revision + 1)
  }

  function changePage(offset: number) {
    setLoading(true)
    setPage((current) => current + offset)
  }

  function applyFilters(next: OrderFilters) {
    if (page === 1 && next.status === filters.status && next.shipmentStatus === filters.shipmentStatus && next.source === filters.source) return
    setFilters(next)
    setPage(1)
    setError(null)
    setLoading(true)
  }

  function addCreatedOrder(order: ShippingOrder) {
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
  }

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

  const assignSelectedOrder = async (assignedSellerId: string, replacementProductId?: string) => {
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

  return {
    liveStatus, selectedId, refreshOrders, addCreatedOrder,
    list: {
      orders, pagination, page, filtered, loading, error, openOrder, retryOrders, changePage,
      searchText, setSearchText, orderSearch, applySearch, filters, applyFilters,
    },
    detail: {
      selectedOrder, detailLoading, detailError, retryDetail, adminActionLoading, detailReload,
      canEditOrder, editOrderOpen, setEditOrderOpen, finishOrderEdit, cancelOrderEdit,
      assignSelectedOrder, removeSelectedOrder, changeOrderStatus,
      applyOrderUpdate, markLabelGenerated,
    },
  }
}
