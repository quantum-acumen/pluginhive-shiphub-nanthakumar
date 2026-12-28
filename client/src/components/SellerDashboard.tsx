import { lazy, Suspense, useState } from 'react'
import { ToastContainer } from 'react-toastify'
import internetIcon from '../assets/internet.png'
import noInternetIcon from '../assets/no-internet.png'
import settingsIcon from '../assets/setting.png'
import userIcon from '../assets/user.png'
import { useAuth } from '../auth/AuthContext'
import { useBulkOrderActions } from '../hooks/useBulkOrderActions'
import { useCreateOrderForm } from '../hooks/useCreateOrderForm'
import { useDashboardOrders } from '../hooks/useDashboardOrders'
import { useDashboardSellers } from '../hooks/useDashboardSellers'
import { BulkOrderDialogs, BulkOrderToolbar } from './BulkOrderActions'
import ErrorBoundary from './common/ErrorBoundary'
import CreateOrderForm from './CreateOrderForm'
import DashboardOrderDetail from './DashboardOrderDetail'
import DashboardOrderList from './DashboardOrderList'
import IntegrationSettings from './IntegrationSettings'

const SellerCarriersPanel = lazy(() => import('./SellerCarriersPanel'))
const ReferenceManager = lazy(() => import('./ReferenceManager'))
const AdminSellersPanel = lazy(() => import('./AdminSellersPanel'))

export default function SellerDashboard() {
  // AuthContext -> Supply the signed-in identity and role used to display seller or Admin controls.
  const { user, role, getAccessToken, logout } = useAuth()
  const isAdmin = role === 'admin'
  const [activeSection, setActiveSection] = useState<'orders' | 'sellers' | 'carriers'>('orders')
  const [integrationsOpen, setIntegrationsOpen] = useState(false)

  const showOrders = () => {
    setActiveSection('orders')
    window.location.hash = '/'
  }

  const sellersState = useDashboardSellers(isAdmin)
  const { activeSellers, assignedSellerId, setAssignedSellerId, refreshSellers, setSellers } = sellersState
  const { liveStatus, selectedId, list, detail, refreshOrders, addCreatedOrder } = useDashboardOrders({
    isAdmin, ordersActive: activeSection === 'orders', getAccessToken, userId: user?.id, showOrders,
  })
  const draft = useCreateOrderForm(isAdmin, assignedSellerId, addCreatedOrder)
  const bulk = useBulkOrderActions(list.orders, isAdmin, (activeSection === 'orders' && !selectedId) || integrationsOpen)

  function onCreateSellerChange(id: string) {
    setAssignedSellerId(id)
    draft.updateForm({ productId: undefined })
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#/" onClick={showOrders}>
          <span className="brand-mark" aria-hidden="true">S</span>
          <span>ShipHub</span>
        </a>
        <nav className="primary-nav" aria-label="Main navigation">
          <button
            className={activeSection === 'orders' ? 'active' : ''}
            aria-current={activeSection === 'orders' ? 'page' : undefined}
            onClick={showOrders}
            type="button"
          >
            Orders
          </button>
          {isAdmin && (
            <button
              className={activeSection === 'sellers' ? 'active' : ''}
              aria-current={activeSection === 'sellers' ? 'page' : undefined}
              onClick={() => setActiveSection('sellers')}
              type="button"
            >
              Sellers
            </button>
          )}
          <button
            className={activeSection === 'carriers' ? 'active' : ''}
            aria-current={activeSection === 'carriers' ? 'page' : undefined}
            onClick={() => setActiveSection('carriers')}
            type="button"
          >
            Carriers
          </button>
        </nav>
        <div className="account-controls">
          <span className="live-status" role="status" aria-live="polite">
            <img
              className="live-status-icon"
              src={liveStatus === 'connected' ? internetIcon : noInternetIcon}
              alt={`Live updates ${liveStatus}`}
              title={`Live updates ${liveStatus}`}
            />
          </span>
          <span className="account-name">
            <img
              className="account-role-icon"
              src={isAdmin ? settingsIcon : userIcon}
              alt={isAdmin ? 'Admin settings' : 'Seller account'}
              title={isAdmin ? 'Admin' : 'Seller'}
            />
            <span className="account-label">{user?.name}</span>
          </span>
          {!isAdmin && <button className="secondary-button" type="button" onClick={() => setIntegrationsOpen(true)}>Integrations</button>}
          <button className="secondary-button" type="button" onClick={logout}>
            Sign out
          </button>
        </div>
      </header>

      <main className="page-content">
        {activeSection === 'sellers' && isAdmin ? (
          <ErrorBoundary key={"seller-accounts"} title="Seller accounts could not load.">
            <Suspense fallback={<p className="message" role="status">Loading seller accounts…</p>}>
              <AdminSellersPanel
                onRefresh={refreshSellers}
                onSellerChange={setSellers}
              />
            </Suspense>
          </ErrorBoundary>
        ) : activeSection === 'carriers' ? (
          <ErrorBoundary key={"carriers"} title="Carriers could not load.">
            <Suspense fallback={<p className="message" role="status">Loading carriers…</p>}>
              {isAdmin ? <ReferenceManager kind="carriers" /> : <SellerCarriersPanel />}
            </Suspense>
          </ErrorBoundary>
        ) : selectedId ? (
          <DashboardOrderDetail detail={detail} sellersState={sellersState} isAdmin={isAdmin} showOrders={showOrders} />
        ) : (
          <DashboardOrderList list={list} sellers={sellersState} isAdmin={isAdmin}
            createOpen={draft.createOpen} createLoading={draft.createLoading} toggleCreate={draft.toggleCreate}
            setCreateOpen={draft.setCreateOpen} onShowSellers={() => {
              setActiveSection('sellers')
              draft.setCreateError(null)
            }} onImport={() => bulk.setBulkOpen('import')}
            createForm={draft.createOpen && <CreateOrderForm isAdmin={isAdmin} activeSellers={activeSellers}
              assignedSellerId={assignedSellerId} sellerId={user?.sellerId} onSellerChange={onCreateSellerChange} draft={draft} />}
            bulkToolbar={<BulkOrderToolbar actions={bulk} isAdmin={isAdmin} />} selection={bulk.selection} />
        )}
      </main>
      <BulkOrderDialogs actions={bulk} sellers={isAdmin ? activeSellers : undefined} onChanged={refreshOrders} />
      {integrationsOpen && <IntegrationSettings webhookEnabled={bulk.webhookEnabled} onClose={() => setIntegrationsOpen(false)} />}
      <ToastContainer />
    </div>
  )
}
