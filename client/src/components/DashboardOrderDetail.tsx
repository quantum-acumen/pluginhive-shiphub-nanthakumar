import { lazy, Suspense } from 'react'
import backIcon from '../assets/back.png'
import type { useDashboardOrders } from '../hooks/useDashboardOrders'
import type { useDashboardSellers } from '../hooks/useDashboardSellers'
import { ORDER_STATUSES } from '../types/order'
import { formatOrderDate } from '../utils/formatOrderDate'
import { shipmentTypeLabel } from '../utils/shipmentDraft'
import ErrorBoundary from './common/ErrorBoundary'
import ErrorMessage from './common/ErrorMessage'
import { ProductPicker } from './ShipmentFields'

const AdminOrderEditForm = lazy(() => import('./AdminOrderEditForm'))
const FulfilmentPanel = lazy(() => import('./FulfilmentPanel'))
const labelEditMessage = 'This order cannot be edited because the shipping label has already been generated.'

interface DashboardOrderDetailProps {
  detail: ReturnType<typeof useDashboardOrders>['detail']
  sellersState: ReturnType<typeof useDashboardSellers>
  isAdmin: boolean
  showOrders: () => void
}

export default function DashboardOrderDetail({ detail, sellersState, isAdmin, showOrders }: DashboardOrderDetailProps) {
  const { sellers, assignedSellerId, setAssignedSellerId } = sellersState
  const { selectedOrder, detailLoading, detailError, retryDetail, adminActionLoading, detailReload, canEditOrder,
    editOrderOpen, setEditOrderOpen, finishOrderEdit, cancelOrderEdit, replacementProductId, setReplacement,
    assignSelectedOrder, removeSelectedOrder, changeOrderStatus, applyOrderUpdate, markLabelGenerated } = detail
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
  )
}
