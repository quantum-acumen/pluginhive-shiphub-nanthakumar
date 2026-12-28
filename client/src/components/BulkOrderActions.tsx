import type { Seller } from '../api/references'
import type { useBulkOrderActions } from '../hooks/useBulkOrderActions'
import BulkOrdersDialog from './BulkOrdersDialog'
import ErrorMessage from './common/ErrorMessage'

type BulkActions = ReturnType<typeof useBulkOrderActions>

export function BulkOrderToolbar({ actions, isAdmin }: { actions: BulkActions; isAdmin: boolean }) {
  const { bulkError, bulkAvailable, selectedRows, bulkChecking, checkBulkRates } = actions
  return (
    <>
      {bulkError && <ErrorMessage message={bulkError} />}
      {bulkAvailable && !isAdmin && selectedRows.length > 0 && <div className="orders-toolbar">
        <span>{selectedRows.length} selected on this page</span>
        {(['Generate labels', 'Check rates'] as const).map((action) => <button key={action} type="button" className="secondary-button"
          disabled={bulkChecking} onClick={() => checkBulkRates(action === 'Check rates')}>{action}</button>)}
      </div>}
    </>
  )
}

interface BulkOrderDialogsProps {
  actions: BulkActions
  sellers?: Seller[]
  onChanged: () => void
}

export function BulkOrderDialogs({ actions, sellers, onChanged }: BulkOrderDialogsProps) {
  const { bulkOpen, setBulkOpen, bulkStatusMessage, bulkAvailable, bulkLabelOrders, bulkReviewOnly, bulkQuotes } = actions
  return (
    <>
      <BulkOrdersDialog kind="import" open={bulkOpen === 'import'} orders={[]} sellers={sellers}
        unavailableMessage={bulkStatusMessage} onClose={() => setBulkOpen(undefined)} onChanged={onChanged} />
      {bulkAvailable && <BulkOrdersDialog kind="labels" open={bulkOpen === 'labels'} orders={bulkLabelOrders} reviewOnly={bulkReviewOnly}
        rateResults={bulkQuotes} onClose={() => setBulkOpen(undefined)} onChanged={onChanged} />}
    </>
  )
}
