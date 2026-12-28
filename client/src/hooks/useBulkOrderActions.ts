import { useEffect, useState } from 'react'
import { getCarrierRates, getOrder } from '../api/orders'
import { read } from '../api/request'
import type { OrderListRow, ShippingOrder } from '../types/order'
import { errorMessage } from '../utils/errorHandler'
import { defaultPackageDimensions } from '../utils/shipmentDraft'

export function useBulkOrderActions(orders: OrderListRow[], isAdmin: boolean, featuresNeeded: boolean) {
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
  useEffect(() => {
    if (!featuresNeeded || bulkStatus !== 'checking') return
    let active = true
    read<{ bulkJobs: boolean; outboundWebhooks: boolean }>('/api/v1/features').then(({ bulkJobs, outboundWebhooks }) => {
      if (!active) return
      setBulkStatus(bulkJobs ? 'available' : 'disabled')
      setWebhookEnabled(outboundWebhooks)
    }).catch(() => {
      if (active) setBulkStatus('unreachable')
    })
    return () => { active = false }
  }, [featuresNeeded, bulkStatus])
  const selectedRows = orders.filter(({ id }) => bulkSelection.has(id))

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

  const selection = bulkAvailable && !isAdmin ? {
    selected: bulkSelection,
    toggle: (id: string) => setBulkSelection((previous) => {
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
  } : undefined

  return { bulkOpen, setBulkOpen, bulkAvailable, bulkError, bulkChecking, selection, selectedRows,
    checkBulkRates, bulkStatusMessage, bulkLabelOrders, bulkReviewOnly, bulkQuotes, webhookEnabled }
}
