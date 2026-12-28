import type { ComponentProps, ReactNode } from 'react'
import type { useDashboardOrders } from '../hooks/useDashboardOrders'
import type { useDashboardSellers } from '../hooks/useDashboardSellers'
import OrderFiltersPanel from './OrderFilters'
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
  const { pagination, filtered, applySearch, searchText, setSearchText, filters, applyFilters, loading, error, retryOrders,
    orders, orderSearch, openOrder, page, changePage } = list
  const { activeSellers, sellersLoading, sellerLoadError, refreshSellers } = sellers
  return (
    <section aria-labelledby="orders-heading">
      <div className="order-controls order-list-controls">
        <div className="order-list-heading">
          <div>
            <h1 id="orders-heading">Shipping orders</h1>
            <p className="order-count">{pagination.totalRecords} {filtered ? 'matching orders' : 'total orders'}</p>
          </div>
          <div className="order-list-actions">
            <button className="secondary-button" type="button" onClick={onImport}>
              <svg aria-hidden="true" width="14" height="14"><use href="/icons.svg#upload-icon" /></svg>
              Import orders
            </button>
            <button className="create-button" type="button"
              disabled={createLoading || (isAdmin && activeSellers.length === 0)} onClick={toggleCreate}>
              {!createOpen && <span aria-hidden="true">+</span>}
              {createOpen ? 'Cancel' : 'Create order'}
            </button>
          </div>
        </div>
        <OrderFiltersPanel filters={filters} onApply={applyFilters}>
          <form className="order-search" role="search" onSubmit={(event) => {
            event.preventDefault()
            applySearch(searchText)
          }}>
            <input id="customer-search" type="search" maxLength={120}
              aria-label="Search by customer or product"
              placeholder="Search customer or product…"
              value={searchText}
              onChange={(event) => {
                setSearchText(event.target.value)
                if (!event.target.value) applySearch('')
              }} />
            <button type="submit" aria-label="Search" title="Search">
              <svg aria-hidden="true" width="16" height="16"><use href="/icons.svg#search-icon" /></svg>
            </button>
          </form>
        </OrderFiltersPanel>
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
            : filters.status ? `No orders with status ${filters.status}.` : 'No shipping orders yet.'}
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
