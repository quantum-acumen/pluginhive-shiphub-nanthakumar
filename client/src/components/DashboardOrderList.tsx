import type { ComponentProps, ReactNode } from 'react'
import type { useDashboardOrders } from '../hooks/useDashboardOrders'
import type { useDashboardSellers } from '../hooks/useDashboardSellers'
import { ORDER_STATUSES } from '../types/order'
import type { OrderSource, ShipmentType } from '../types/order'
import ErrorMessage from './common/ErrorMessage'
import OrderTable from './OrderTable'

interface DashboardOrderListProps {
  list: ReturnType<typeof useDashboardOrders>['list']
  sellers: ReturnType<typeof useDashboardSellers>
  isAdmin: boolean
  createOpen: boolean
  createLoading: boolean
  toggleCreate: () => void
  setCreateOpen: (open: boolean) => void
  onShowSellers: () => void
  onImport: () => void
  createForm: ReactNode
  bulkToolbar: ReactNode
  selection: ComponentProps<typeof OrderTable>['selection']
}

export default function DashboardOrderList({
  list, sellers, isAdmin, createOpen, createLoading, toggleCreate, setCreateOpen, onShowSellers,
  onImport, createForm, bulkToolbar, selection,
}: DashboardOrderListProps) {
  const { pagination, filtered, applySearch, searchText, setSearchText, orderStatusFilter, filterByStatus,
    shipmentTypeFilter, filterByShipmentType, orderSource, filterBySource, loading, error, retryOrders,
    orders, orderSearch, openOrder, page, changePage } = list
  const { activeSellers, sellersLoading, sellerLoadError, refreshSellers } = sellers
  return (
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
              filterByStatus(ORDER_STATUSES.find((status) => status === event.target.value))
            }}
          >
            <option value="">All statuses</option>
            {ORDER_STATUSES.map((status) => <option key={status} value={status}>{status}</option>)}
          </select>
        </div>
        <div className="order-status-filter">
          <select aria-label="Shipment type" value={shipmentTypeFilter ?? ''} onChange={(event) => {
            // Order Filter Step 01 -> Apply the shipment type to GET /api/v1/search/orders and reset pagination.
            filterByShipmentType((event.target.value || undefined) as ShipmentType | undefined)
          }}>
            <option value="">All Shipments</option>
            <option value="DOMESTIC">Domestic</option>
            <option value="INTERNATIONAL">International</option>
          </select>
        </div>
        <div className="order-status-filter">
          <select aria-label="Order source" value={orderSource ?? ''} onChange={(event) => {
            filterBySource((event.target.value || undefined) as OrderSource | undefined)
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
            onClick={toggleCreate}
          >
            {createOpen ? 'Cancel' : 'Create order'}
          </button>
          <button className="secondary-button" type="button" onClick={onImport}>Import orders</button>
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
              onClick={onShowSellers}
            >
              Go to Sellers tab
            </button>
          </div>
        )}

      {createForm}
      {loading && <p className="message" role="status">Loading orders…</p>}
      {error && (
        <ErrorMessage message={error} onRetry={retryOrders} />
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
      {bulkToolbar}
      {!loading && !error && orders.length > 0 && (
        <OrderTable orders={orders} showShipment={!isAdmin} showProduct={Boolean(orderSearch)} onOpen={openOrder}
          selection={selection} />
      )}
      {!loading && pagination.totalPages > 1 && (
        <div className="pagination">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => changePage(-1)}
          >
            Previous
          </button>
          <span>Page {pagination.page} of {pagination.totalPages}</span>
          <button
            type="button"
            disabled={page >= pagination.totalPages}
            onClick={() => changePage(1)}
          >
            Next
          </button>
        </div>
      )}
    </section>
  )
}
