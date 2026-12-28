import { useEffect, useEffectEvent, useState } from 'react'
import { io } from 'socket.io-client'

interface DashboardLiveOptions {
  getAccessToken: () => string | null
  userId: string | undefined
  pollingEnabled: boolean
  isAdmin: boolean
  selectedId: string | null
  filtered: boolean
  onRefresh: (changedOrderIds?: ReadonlySet<string>) => void
}

const liveConnectionWaitMs = 500
const shipmentRefreshDebounceMs = 120
const shipmentRefreshMaxWaitMs = 400
const dashboardPollMs = 3000

export function useDashboardLiveUpdates({
  getAccessToken, userId, pollingEnabled, isAdmin, selectedId, filtered, onRefresh,
}: DashboardLiveOptions) {
  const [liveStatus, setLiveStatus] = useState<'connecting' | 'connected' | 'disconnected'>(
    () => getAccessToken() ? 'connecting' : 'disconnected',
  )
  const [orderReadsReady, setOrderReadsReady] = useState(() => !getAccessToken())
  const refreshLiveOrders = useEffectEvent(onRefresh)

  useEffect(() => {
    if (!pollingEnabled) return
    const refresh = () => {
      if (document.visibilityState === 'visible') refreshLiveOrders()
    }
    const id = window.setInterval(refresh, liveStatus === 'connected' ? 15000 : dashboardPollMs)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [pollingEnabled, isAdmin, selectedId, filtered, liveStatus])

  useEffect(() => {
    const token = getAccessToken()
    if (!token) return
    const socketBaseUrl = (import.meta.env.VITE_API_BASE_URL || window.location.origin).replace(/\/api\/v1\/?$/, '')
    const socket = io(socketBaseUrl, {
      auth: (callback) => callback({ token: getAccessToken() }),
      reconnection: true,
      transports: ['websocket', 'polling'],
      tryAllTransports: true,
      withCredentials: true,
      autoConnect: false,
    })
    let needsCatchUp = false
    let shipmentRefreshTimer: number | undefined
    let shipmentBurstStartedAt: number | undefined
    let reconnectTimer: number | undefined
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
    socket.on('disconnect', (reason) => {
      handleOffline()
      if (reason === 'io server disconnect') {
        reconnectTimer = window.setTimeout(() => {
          if (getAccessToken()) socket.connect()
        }, 5000)
      }
    })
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
    socket.connect()
    return () => {
      window.clearTimeout(fallback)
      window.clearTimeout(shipmentRefreshTimer)
      window.clearTimeout(reconnectTimer)
      socket.removeAllListeners()
      socket.disconnect()
    }
  }, [getAccessToken, userId])

  return { liveStatus, orderReadsReady }
}
