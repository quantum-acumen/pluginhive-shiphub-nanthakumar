import { useEffect, useRef, useState } from 'react'
import { request } from '../api/request'
import { getOrder, getShipment, getShipmentDocument } from '../api/orders'
import { openShipmentDocumentTab, renderShippingLabel } from '../utils/shippingLabel'
import { errorMessage } from '../utils/errorHandler'
import Modal from './common/Modal'
import ErrorMessage from './common/ErrorMessage'
import type { Seller } from '../api/references'
import type { ShippingOrder } from '../types/order'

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

function rateState(order: ShippingOrder) {
  if (order.shippingLabelGenerated) return 'Label already generated'
  if (order.status !== 'Pending') return 'Ineligible'
  return order.selectedRate ? 'Ready to generate' : 'Rate selection required'
}

export default function BulkOrdersDialog({ kind, open, orders, sellers, reviewOnly, rateResults, unavailableMessage, onClose, onChanged }: {
  kind: 'import' | 'labels'
  open: boolean
  orders: ShippingOrder[]
  sellers?: Seller[]
  reviewOnly?: boolean
  rateResults?: Record<string, string>
  unavailableMessage?: string
  onClose: () => void
  onChanged: () => void
}) {
  const submissionKey = useRef(crypto.randomUUID())
  const [job, setJob] = useState<BulkJob>()
  const [file, setFile] = useState<File>()
  const [sellerId, setSellerId] = useState('')
  const [dryRun, setDryRun] = useState(true)
  const [authorizeCheapest, setAuthorizeCheapest] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const base = kind === 'import' ? '/api/v1/orders/bulk' : '/api/v1/orders/labels/bulk'
  const jobId = job?.jobId
  const running = Boolean(job && active.has(job.status))
  const eligible = orders.filter((order) => rateState(order) === 'Ready to generate' || (authorizeCheapest && rateState(order) === 'Rate selection required'))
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

  const resetKey = () => { submissionKey.current = crypto.randomUUID() }

  async function submit() {
    const format = file?.name.split('.').at(-1)?.toLowerCase()
    if (kind === 'import' && (!file || !['csv', 'json'].includes(format ?? '') || !file.size || file.size > 256 * 1024)) {
      setError('Choose a CSV or JSON file up to 256 KiB.')
      return
    }
    await perform(async () => {
      const data = kind === 'import' && file
        ? { format, content: await file.text(), dryRun, ...(sellers ? { sellerId } : {}) }
        : { orderIds: eligible.map(({ id }) => id), policy: authorizeCheapest ? 'cheapest' : 'selected' }
      setJob(await request<BulkJob>(base, {
        method: 'POST', headers: { 'Idempotency-Key': submissionKey.current }, body: JSON.stringify(data),
      }))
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

  return (
    <Modal open={open} titleId={`bulk-${kind}-title`} onClose={onClose}>
      <div className="rate-dialog-header">
        <h2 id={`bulk-${kind}-title`}>{kind === 'import' ? 'Import orders' : reviewOnly ? 'Check rates' : 'Generate labels'}</h2>
        <button type="button" className="secondary-button" onClick={onClose}>Close</button>
      </div>
      {unavailableMessage && <p className="message" role="status">{unavailableMessage}</p>}
      {error && <ErrorMessage message={error} />}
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
          <p>{eligible.length} eligible selected orders.</p>
          {!reviewOnly && <label><input type="checkbox" checked={authorizeCheapest} onChange={(event) => {
            setAuthorizeCheapest(event.target.checked)
            resetKey()
          }} /> Authorize purchase of the cheapest eligible service when an order has no selected rate</label>}
          <ul>{orders.map((order) => <li key={order.id}><a href={`#/orders/${order.id}`} onClick={onClose}>{order.orderNumber}</a> · {[rateState(order), rateResults?.[order.id]].filter(Boolean).join(' · ')}</li>)}</ul>
        </>}
        {!reviewOnly && <button className="create-button" disabled={busy || (kind === 'labels' && !eligible.length)}>{busy ? 'Submitting…' : kind === 'labels' ? 'Confirm and generate' : dryRun ? 'Validate file' : 'Start import'}</button>}
      </form>}
      {job && <>
        <p role="status">{job.status} · {job.processed} of {job.total} processed · {job.successful} {job.mode === 'validate' ? 'valid' : 'successful'} · {job.failed} {job.mode === 'validate' ? 'invalid' : 'failed'}</p>
        <progress aria-label="Job progress" max={job.total} value={job.processed} />
        {job.canConfirm && <button className="create-button" type="button" disabled={busy} onClick={() => void perform(async () => {
          setJob(await request<BulkJob>(`${base}/${job.jobId}/confirm`, { method: 'POST' }))
        })}>Import valid orders</button>}
        {!running && retryable && <button className="secondary-button" type="button" disabled={busy} onClick={() => void perform(async () => {
          setJob(await request<BulkJob>(`${base}/${job.jobId}/retry`, { method: 'POST' }))
        })}>Retry failed</button>}
        {kind === 'import' && job.failed > 0 && <button className="secondary-button" type="button" disabled={busy} onClick={() => void perform(async () => {
          const report = await request<{ rows: BulkRow[] }>(`${base}/${job.jobId}/errors`)
          download('shiphub-import-errors.json', JSON.stringify(report.rows, null, 2), 'application/json')
        })}>Download errors</button>}
        {kind === 'labels' && <ul>{job.rows.map(({ row, state, orderId, message }) => orderId && <li key={row}>
          <a href={`#/orders/${orderId}`} onClick={onClose}>{orders.find(({ id }) => id === orderId)?.orderNumber ?? `Order ${row}`}</a>
          {' · '}{message ?? state}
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
        }}>Start another job</button>}
      </>}
    </Modal>
  )
}
