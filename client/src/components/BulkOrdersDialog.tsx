import { useEffect, useRef, useState } from 'react'
import { request } from '../api/request'
import { getOrder, getShipment, getShipmentDocument } from '../api/orders'
import { openShipmentDocumentTab, renderShippingLabel } from '../utils/shippingLabel'
import { errorMessage } from '../utils/errorHandler'
import { dimensionFields } from '../utils/shipmentDraft'
import Modal from './common/Modal'
import ErrorMessage from './common/ErrorMessage'
import type { Seller } from '../api/references'
import type { PackageDimensions, ShippingOrder } from '../types/order'

interface BulkRow {
  row: number
  state: string
  orderId?: string
  code?: string
  message?: string
}

interface BulkJob {
  jobId: string
  status: string
  mode: string
  total: number
  processed: number
  successful: number
  failed: number
  remaining: number
  canConfirm: boolean
  dispatchDelayed?: boolean
  rows: BulkRow[]
}

const active = new Set(['Queued', 'Validating', 'Processing'])
const csvTemplate = 'customerName,origin,destination,shipmentDate,estimatedDelivery,packageCount,weightKg\nExample Customer,Chennai,Bengaluru,2027-01-15,2027-01-18,1,1.5\n'

function download(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function rateState(order: ShippingOrder, readyForQuote: boolean) {
  if (order.shippingLabelGenerated) return 'Label already generated'
  if (order.status !== 'Pending') return 'Ineligible'
  if (order.selectedRate) return 'Ready to generate'
  if (readyForQuote) return 'Ready to choose cheapest rate'
  return order.dimensions ? 'Rate selection required' : 'Package dimensions required'
}

function completeDimensions(draft?: Partial<PackageDimensions>): draft is PackageDimensions {
  return dimensionFields.every(([field]) => {
    const value = draft?.[field]
    return typeof value === 'number' && value >= 0.01 && value <= 300
  })
}

export default function BulkOrdersDialog({
  kind, open, orders, sellers, reviewOnly, rateResults, reviewError, unavailableMessage, onClose, onChanged, onJobPresenceChange,
}: {
  kind: 'import' | 'labels'
  open: boolean
  orders: ShippingOrder[]
  sellers?: Seller[]
  reviewOnly?: boolean
  rateResults?: Record<string, string>
  reviewError?: string
  unavailableMessage?: string
  onClose: () => void
  onChanged: () => void
  onJobPresenceChange?: (hasJob: boolean) => void
}) {
  const submission = useRef<{ body: string; key: string }>(undefined)
  const [job, setJob] = useState<BulkJob>()
  const [file, setFile] = useState<File>()
  const [sellerId, setSellerId] = useState('')
  const [dryRun, setDryRun] = useState(true)
  const [cheapestConsent, setCheapestConsent] = useState<{ orders: ShippingOrder[]; sellerId: string }>()
  const [dimensionDraft, setDimensionDraft] = useState<{
    orders: ShippingOrder[]; values: Record<string, Partial<PackageDimensions>>
  }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const base = kind === 'import' ? '/api/v1/orders/bulk' : '/api/v1/orders/labels/bulk'
  const jobId = job?.jobId
  const running = Boolean(job && active.has(job.status))
  const labelSellers = sellers?.filter(({ id }) => orders.some((order) =>
    order.sellerId === id && order.status === 'Pending' && !order.shippingLabelGenerated))
  const labelSellerId = labelSellers?.length === 1 ? labelSellers[0].id
    : labelSellers?.some(({ id }) => id === sellerId) ? sellerId : ''
  const authorizeCheapest = cheapestConsent?.orders === orders && cheapestConsent.sellerId === labelSellerId
  const dimensions = dimensionDraft?.orders === orders ? dimensionDraft.values : {}
  const inSellerScope = (order: ShippingOrder) => !sellers || order.sellerId === labelSellerId
  const canQuote = (order: ShippingOrder) => authorizeCheapest && inSellerScope(order) &&
    Boolean(order.dimensions || completeDimensions(dimensions[order.id]))
  const eligible = orders.filter((order) => inSellerScope(order) && order.status === 'Pending' &&
    !order.shippingLabelGenerated && (order.selectedRate || canQuote(order)))
  const retryable = job?.rows.some(({ state }) => state === 'failed')

  useEffect(() => {
    if (!jobId || !running) return
    let stopped = false
    let timer: number
    let fetching = false
    const poll = async () => {
      if (fetching || stopped) return
      window.clearTimeout(timer)
      fetching = true
      try {
        const updated = await request<BulkJob>(`${base}/${jobId}`)
        if (stopped) return
        setJob(updated)
        setError('')
        if (!active.has(updated.status)) {
          if (updated.mode === 'execute' && updated.successful) onChanged()
          return
        }
      } catch (cause) {
        if (!stopped) setError(errorMessage(cause, 'Could not read job progress.'))
      } finally {
        fetching = false
      }
      if (!stopped) timer = window.setTimeout(poll, 2000)
    }
    timer = window.setTimeout(poll, 1000)
    const onProgress = (event: Event) => {
      if ((event as CustomEvent<string>).detail === jobId) void poll()
    }
    window.addEventListener('shiphub:bulk-progress', onProgress)
    return () => {
      stopped = true
      window.clearTimeout(timer)
      window.removeEventListener('shiphub:bulk-progress', onProgress)
    }
  }, [jobId, running, base, onChanged])

  async function perform(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await action() }
    catch (cause) { setError(errorMessage(cause, 'Could not complete this action.')) }
    finally { setBusy(false) }
  }

  const resetKey = () => { submission.current = undefined }

  async function submit() {
    const format = file?.name.split('.').at(-1)?.toLowerCase()
    if (kind === 'import' && (!file || !['csv', 'json'].includes(format ?? '') || !file.size || file.size > 256 * 1024)) {
      setError('Choose a CSV or JSON file up to 256 KiB.')
      return
    }
    if (kind === 'labels' && (reviewOnly || !eligible.length)) return
    await perform(async () => {
      const dimensionsByOrder = Object.fromEntries(eligible
        .filter((order) => !order.selectedRate && !order.dimensions && completeDimensions(dimensions[order.id]))
        .map(({ id }) => [id, dimensions[id]]))
      const data = kind === 'import' && file
        ? { format, content: await file.text(), dryRun, ...(sellers ? { sellerId } : {}) }
        : { orderIds: eligible.map(({ id }) => id).sort(), policy: authorizeCheapest ? 'cheapest' : 'selected',
          ...(Object.keys(dimensionsByOrder).length ? { dimensionsByOrder } : {}),
          ...(sellers ? { sellerId: labelSellerId } : {}) }
      const body = JSON.stringify(data)
      if (submission.current?.body !== body) submission.current = { body, key: crypto.randomUUID() }
      const created = await request<BulkJob>(base, {
        method: 'POST', headers: { 'Idempotency-Key': submission.current.key }, body,
      })
      setJob(created)
      onJobPresenceChange?.(true)
      if (!active.has(created.status) && created.mode === 'execute' && created.successful) onChanged()
    })
  }

  function print(orderId: string) {
    const tab = openShipmentDocumentTab('parcel-label')
    if (!tab) { setError('Allow pop-ups to open the label.'); return }
    void perform(async () => {
      try {
        const [order, shipment] = await Promise.all([getOrder(orderId), getShipment(orderId)])
        if (!shipment) throw new Error('Label is not available yet.')
        renderShippingLabel(tab, order, shipment)
      } catch (cause) {
        tab.close()
        throw cause
      }
    })
  }

  const close = () => { if (!busy || kind === 'import') onClose() }
  return (
    <Modal open={open} titleId={`bulk-${kind}-title`} onClose={close}>
      <div className="rate-dialog-header">
        <h2 id={`bulk-${kind}-title`}>{kind === 'import' ? 'Import orders' : reviewOnly ? 'Check rates' : 'Generate labels'}</h2>
        <button type="button" className="secondary-button" disabled={busy && kind === 'labels'} onClick={close}>Close</button>
      </div>
      {unavailableMessage && <p className="message" role="status">{unavailableMessage}</p>}
      {error && <ErrorMessage message={error} />}
      {reviewError && !job && <ErrorMessage message={reviewError} />}
      {!unavailableMessage && !job && <form className="order-create-form" onSubmit={(event) => { event.preventDefault(); void submit() }}>
        {kind === 'import' ? <>
          {sellers && <label>Seller <select required value={sellerId} onChange={(event) => { setSellerId(event.target.value); resetKey() }}>
            <option value="">Select a seller</option>
            {sellers.map((seller) => <option key={seller.id} value={seller.id}>{seller.name}</option>)}
          </select></label>}
          <label>CSV or JSON file <input type="file" accept=".csv,.json" required onChange={(event) => { setFile(event.target.files?.[0]); resetKey() }} /></label>
          <button className="secondary-button" type="button" onClick={() => download('shiphub-orders.csv', csvTemplate, 'text/csv')}>Download sample CSV</button>
          <label><input type="checkbox" checked={dryRun} onChange={(event) => { setDryRun(event.target.checked); resetKey() }} /> Validate before importing</label>
        </> : <>
          {!reviewOnly && labelSellers && <label>Seller <select required value={labelSellerId}
            onChange={(event) => setSellerId(event.target.value)}>
            <option value="">Select a seller</option>
            {labelSellers.map((seller) => <option key={seller.id} value={seller.id}>{seller.name}</option>)}
          </select></label>}
          {!reviewOnly && sellers && labelSellers?.length === 0 && <p>No active seller has pending orders in this selection.</p>}
          {!reviewOnly && <p>{eligible.length} eligible selected orders.</p>}
          {!reviewOnly && <label><input type="checkbox" checked={authorizeCheapest} disabled={busy} onChange={(event) => {
            setCheapestConsent(event.target.checked ? { orders, sellerId: labelSellerId } : undefined)
          }} /> Authorize purchase of the cheapest eligible service when an order has no selected rate</label>}
          <ul>{orders.map((order) => <li key={order.id}>
            <a href={`#/orders/${order.id}`} onClick={onClose}>{order.orderNumber}</a>
            {' · '}{[rateState(order, canQuote(order)),
              !reviewOnly && labelSellerId && !inSellerScope(order) ? 'Outside selected seller' : rateResults?.[order.id],
            ].filter(Boolean).join(' · ')}
            {!reviewOnly && authorizeCheapest && inSellerScope(order) && order.status === 'Pending' &&
              !order.shippingLabelGenerated && !order.selectedRate && !order.dimensions && (
              <fieldset className="rate-fieldset" disabled={busy}>
                <legend>Package dimensions for {order.orderNumber}</legend>
                <div className="dimension-fields">
                  {dimensionFields.map(([field, label]) => <label key={field}>{label}
                    <input type="number" min="0.01" max="300" step="any" value={dimensions[order.id]?.[field] ?? ''}
                      onChange={(event) => setDimensionDraft({ orders, values: {
                        ...dimensions, [order.id]: { ...dimensions[order.id],
                          [field]: event.target.value ? event.target.valueAsNumber : undefined },
                      } })} />
                  </label>)}
                </div>
              </fieldset>
            )}
          </li>)}</ul>
        </>}
        {!reviewOnly && <button className="create-button" disabled={busy || (kind === 'labels' && !eligible.length)}>{busy ? 'Submitting…' : kind === 'labels' ? 'Confirm and generate' : dryRun ? 'Validate file' : 'Start import'}</button>}
      </form>}
      {job && <>
        <p role="status">{job.status} · {job.processed} of {job.total} processed · {job.successful} {job.mode === 'validate' ? 'valid' : 'successful'} · {job.failed} {job.mode === 'validate' ? 'invalid' : 'failed'}</p>
        {job.status === 'Queued' && job.dispatchDelayed && <p className="message" role="status">
          The bulk queue is unavailable. This job will be dispatched automatically when it reconnects.
        </p>}
        <progress aria-label="Job progress" max={job.total} value={job.processed} />
        {job.canConfirm && <button className="create-button" type="button" disabled={busy} onClick={() => void perform(async () => {
          setJob(await request<BulkJob>(`${base}/${job.jobId}/confirm`, { method: 'POST' }))
        })}>Import valid orders</button>}
        {!running && retryable && <button className="secondary-button" type="button" disabled={busy} onClick={() => void perform(async () => {
          setJob(await request<BulkJob>(`${base}/${job.jobId}/retry`, { method: 'POST' }))
          })}>{busy ? 'Submitting…' : 'Retry failed'}</button>}
        {kind === 'import' && job.failed > 0 && <button className="secondary-button" type="button" disabled={busy} onClick={() => void perform(async () => {
          const report = await request<{ rows: BulkRow[] }>(`${base}/${job.jobId}/errors`)
          download('shiphub-import-errors.json', JSON.stringify(report.rows, null, 2), 'application/json')
        })}>Download errors</button>}
        {kind === 'labels' && <ul>{job.rows.map(({ row, state, orderId, message }) => orderId && <li key={row}>
          <a href={`#/orders/${orderId}`} onClick={onClose}>{orders.find(({ id }) => id === orderId)?.orderNumber ?? `Order ${row}`}</a>
          {' · '}{message ?? (state === 'succeeded' ? 'Label ready' : state)}
          {state === 'succeeded' && <>
            <button className="secondary-button" type="button" disabled={busy} onClick={() => print(orderId)}>Print</button>
            <button className="secondary-button" type="button" disabled={busy} onClick={() => void perform(async () => {
              const document = await getShipmentDocument(orderId, 'label')
              download('shipping-label.json', JSON.stringify(document, null, 2), 'application/json')
            })}>Download</button>
          </>}
        </li>)}</ul>}
        {!running && <button className="secondary-button" type="button" disabled={busy} onClick={() => {
          setJob(undefined)
          setFile(undefined)
          resetKey()
          if (kind === 'labels') {
            setCheapestConsent(undefined)
            setSellerId('')
            onJobPresenceChange?.(false)
            onClose()
          }
        }}>Start another job</button>}
      </>}
    </Modal>
  )
}
