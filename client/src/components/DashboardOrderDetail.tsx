import { lazy, Suspense, useState } from 'react'
import backIcon from '../assets/back.png'
import type { useDashboardOrders } from '../hooks/useDashboardOrders'
import type { useDashboardSellers } from '../hooks/useDashboardSellers'
import { ORDER_STATUSES } from '../types/order'
import { formatOrderDate } from '../utils/formatOrderDate'
import { shipmentTypeLabel } from '../utils/shipmentDraft'
import { useAuth } from '../auth/AuthContext'
import IconButton from './common/IconButton'
import ErrorBoundary from './common/ErrorBoundary'
import ErrorMessage from './common/ErrorMessage'
import { ProductPicker } from './ShipmentFields'

const AdminOrderEditForm = lazy(() => import('./AdminOrderEditForm'))
const FulfilmentPanel = lazy(() => import('./FulfilmentPanel'))

interface DashboardOrderDetailProps {
  detail: ReturnType<typeof useDashboardOrders>['detail']
  sellersState: ReturnType<typeof useDashboardSellers>
  isAdmin: boolean
  showOrders: () => void
}

export default function DashboardOrderDetail({ detail, sellersState, isAdmin, showOrders }: DashboardOrderDetailProps) {
  const { sellers, activeSellers } = sellersState
  const { user } = useAuth()
  const [assignmentOrder, setAssignmentOrder] = useState<string>()
  const { selectedOrder, detailLoading, detailError, retryDetail, adminActionLoading, detailReload, canEditOrder,
    editOrderOpen, setEditOrderOpen, finishOrderEdit, cancelOrderEdit,
    assignSelectedOrder, removeSelectedOrder, changeOrderStatus, applyOrderUpdate, markLabelGenerated } = detail
  const historical = selectedOrder?.shipmentType === 'INTERNATIONAL'
  const locked = selectedOrder?.shippingLabelGenerated
  const canManage = canEditOrder && !adminActionLoading
  const canReassign = canEditOrder && !historical && !selectedOrder?.selectedRate &&
    activeSellers.some(({ id }) => id !== selectedOrder?.sellerId)
  return (
    <section aria-labelledby="detail-heading">
      <button className="back-button" onClick={showOrders} type="button">
        <img src={backIcon} alt="" width={16} height={16} />
        All orders
      </button>
      {detailLoading && <p className="message">Loading order details…</p>}
      {detailError && (
        <ErrorMessage message={detailError} onRetry={retryDetail} />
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
                {selectedOrder.senderAddress && <span>{[selectedOrder.senderAddress.name, selectedOrder.senderAddress.street, selectedOrder.senderAddress.street2,
                  selectedOrder.senderAddress.region, selectedOrder.senderAddress.postalCode].filter(Boolean).join(', ')}</span>}
              </div>
              <span className="route-arrow" aria-hidden="true">→</span>
              <div>
                <span className="field-label">To</span>
                <strong>{selectedOrder.destination}{selectedOrder.receiverCountryCode && `, ${selectedOrder.receiverCountryCode}`}</strong>
                {selectedOrder.receiverAddress && <span>{[selectedOrder.receiverAddress.name, selectedOrder.receiverAddress.street, selectedOrder.receiverAddress.street2,
                  selectedOrder.receiverAddress.region, selectedOrder.receiverAddress.postalCode].filter(Boolean).join(', ')}</span>}
              </div>
            </div>
            <dl className="detail-grid">
              <div><dt>Shipment type</dt><dd>{shipmentTypeLabel(selectedOrder.shipmentType)}</dd></div>
              {selectedOrder.productName && <div><dt>Product</dt><dd>{selectedOrder.productName}{selectedOrder.productQuantity ? ` × ${selectedOrder.productQuantity}` : ''}</dd></div>}
              <div><dt>Customer</dt><dd>{selectedOrder.customerName}</dd></div>
              {selectedOrder.productCategory && <div><dt>Product category</dt><dd>{selectedOrder.productCategory}</dd></div>}
              <div><dt>Shipment date</dt><dd>{formatOrderDate(selectedOrder.shipmentDate)}</dd></div>
              <div><dt>Estimated delivery</dt><dd>{formatOrderDate(selectedOrder.estimatedDelivery)}</dd></div>
              <div><dt>Packages</dt><dd>{selectedOrder.packageCount}</dd></div>
              <div><dt>Total weight</dt><dd>{selectedOrder.weightKg} kg</dd></div>
              <div><dt>Created</dt><dd>{formatOrderDate(selectedOrder.createdAt.slice(0, 10))}</dd></div>
            </dl>
          </div>
          <section className="order-controls order-management" aria-labelledby="order-management-heading">
            <h2 id="order-management-heading">Order management</h2>
            <div className="order-management-fields">
              {isAdmin ? (
                <label className="order-management-field">
                  Order status
                  <select value={selectedOrder.status} disabled={adminActionLoading || selectedOrder.status === 'Cancelled'}
                    onChange={(event) => {
                      const status = ORDER_STATUSES.find((candidate) => candidate === event.target.value)
                      if (status) void changeOrderStatus(status)
                    }}>
                    {ORDER_STATUSES.map((status) => (
                      <option key={status} value={status}
                        disabled={status === 'Cancelled' && selectedOrder.status !== 'Cancelled' && !canEditOrder}>
                        {status}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <div className="order-management-field">
                  <span>Order status</span>
                  <span className="order-management-value">{selectedOrder.status}</span>
                </div>
              )}
              <div className="order-management-field">
                <span>Assigned seller</span>
                <span className="order-management-value">{(isAdmin
                  ? sellers.find(({ id }) => id === selectedOrder.sellerId)?.name
                  : user?.name) ?? selectedOrder.sellerId ?? 'Unassigned'}</span>
              </div>
            </div>
            <div className="admin-order-actions">
              <IconButton icon="pencil" showLabel label={editOrderOpen ? 'Cancel edit' : 'Edit order'}
                disabled={!canManage || historical} aria-pressed={editOrderOpen}
                aria-describedby={locked ? 'order-edit-lock' : undefined}
                onClick={() => { setAssignmentOrder(undefined); setEditOrderOpen((open) => !open) }} />
              {isAdmin && <>
                <button className="secondary-button" type="button" disabled={!canReassign || adminActionLoading}
                  aria-expanded={canReassign && assignmentOrder === selectedOrder.id}
                  aria-describedby={locked ? 'order-edit-lock' : undefined}
                  onClick={() => {
                    setEditOrderOpen(false)
                    setAssignmentOrder(assignmentOrder === selectedOrder.id ? undefined : selectedOrder.id)
                  }}>
                  <svg aria-hidden="true" width="18" height="18"><use href="/icons.svg#reassign-icon" /></svg>
                  Reassign order
                </button>
                <IconButton icon="trash" showLabel label="Delete order" className="order-delete-button"
                  disabled={!canManage || Boolean(selectedOrder.selectedRate)}
                  aria-describedby={locked ? 'order-edit-lock' : undefined}
                  onClick={() => void removeSelectedOrder()} />
              </>}
            </div>
            {isAdmin && canReassign && assignmentOrder === selectedOrder.id && <AssignmentForm
              key={selectedOrder.id + selectedOrder.sellerId}
              sellers={activeSellers.filter(({ id }) => id !== selectedOrder.sellerId)}
              requiresProduct={Boolean(selectedOrder.productId)} busy={adminActionLoading}
              onAssign={assignSelectedOrder} />}
            {locked && <div id="order-edit-lock" className="order-edit-lock" role="status">
              <svg aria-hidden="true" width="16" height="16"><use href="/icons.svg#lock-icon" /></svg>
              <div>
                <strong>Order is locked</strong>
                <p>A shipping label has already been generated. {isAdmin
                  ? 'Editing, reassignment and deletion are restricted.' : 'Editing is restricted.'}</p>
              </div>
            </div>}
          </section>
          {historical && <p className="message">This historical cross-border order is available for tracking.</p>}
          {canEditOrder && !historical && editOrderOpen && (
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
  )
}

function AssignmentForm({ sellers, requiresProduct, busy, onAssign }: {
  sellers: ReturnType<typeof useDashboardSellers>['activeSellers']
  requiresProduct: boolean
  busy: boolean
  onAssign: (sellerId: string, productId?: string) => Promise<void>
}) {
  const [sellerId, setSellerId] = useState('')
  const [productId, setProductId] = useState('')
  return <div className="order-assignment-form">
    <label className="order-management-field">New seller
      <select value={sellerId} disabled={busy} onChange={(event) => { setSellerId(event.target.value); setProductId('') }}>
        <option value="">Choose a seller</option>
        {sellers.map((seller) => <option key={seller.id} value={seller.id}>{seller.name} ({seller.email})</option>)}
      </select>
    </label>
    {requiresProduct && sellerId && <ProductPicker key={sellerId} sellerId={sellerId}
      value={productId} onChange={(id) => setProductId(id ?? '')} />}
    <button className="secondary-button" type="button" disabled={busy || !sellerId || requiresProduct && !productId}
      onClick={() => void onAssign(sellerId, productId || undefined)}>Save assignment</button>
  </div>
}
