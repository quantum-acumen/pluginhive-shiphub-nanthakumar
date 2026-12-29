import { useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ORDER_STATUSES, SHIPMENT_STATUSES } from '../types/order'
import type { OrderFilters, OrderSource, OrderStatus, ShipmentStatus } from '../types/order'

export default function OrderFiltersPanel({ filters, onApply, children }: {
  filters: OrderFilters
  onApply: (filters: OrderFilters) => void
  children: ReactNode
}) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [draft, setDraft] = useState<OrderFilters>({})
  const count = Object.values(filters).filter(Boolean).length

  function apply(next: OrderFilters) {
    onApply(next)
    setExpanded(false)
    trigger.current?.focus()
  }

  return <>
    <div className="orders-toolbar">
      {children}
      <button type="button" ref={trigger} className="secondary-button order-filter-toggle"
        aria-controls={id} aria-expanded={expanded}
        onClick={() => { if (!expanded) setDraft(filters); setExpanded(!expanded) }}>
        <svg aria-hidden="true" width="16" height="16"><use href="/icons.svg#filter-icon" /></svg>
        Filters{count > 0 && <span className="order-filter-count"> {count}</span>}
      </button>
    </div>
    <form id={id} hidden={!expanded} className="order-filter-panel" aria-label="Order filters"
      onSubmit={(event) => { event.preventDefault(); apply(draft) }}>
      <label><span className="order-filter-label">Order status</span>
        <select value={draft.status ?? ''} onChange={(event) => setDraft({ ...draft, status: (event.target.value || undefined) as OrderStatus | undefined })}>
          <option value="">All statuses</option>
          {ORDER_STATUSES.map((status) => <option key={status}>{status}</option>)}
        </select>
      </label>
      <label><span className="order-filter-label">Shipment status</span>
        <select value={draft.shipmentStatus ?? ''} onChange={(event) => setDraft({ ...draft, shipmentStatus: (event.target.value || undefined) as ShipmentStatus | undefined })}>
          <option value="">All shipments</option>
          {SHIPMENT_STATUSES.map((status) => <option key={status} value={status}>{status.replace(/([a-z])([A-Z])/g, '$1 $2')}</option>)}
        </select>
      </label>
      <label><span className="order-filter-label">Order source</span>
        <select value={draft.source ?? ''} onChange={(event) => setDraft({ ...draft, source: (event.target.value || undefined) as OrderSource | undefined })}>
          <option value="">All sources</option><option value="manual">Manual</option>
          <option value="import">File import</option><option value="external">External API</option>
        </select>
      </label>
      <div className="form-actions">
        <button type="button" className="order-filter-reset" aria-label="Reset filters" onClick={() => apply({})}>Reset</button>
        <button type="submit" className="create-button">Apply Filters</button>
      </div>
    </form>
  </>
}
