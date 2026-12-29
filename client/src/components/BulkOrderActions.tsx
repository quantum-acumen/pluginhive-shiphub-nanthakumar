import type { Seller } from '../api/references'
import type { useBulkOrderActions } from '../hooks/useBulkOrderActions'
import BulkOrdersDialog from './BulkOrdersDialog'
import ErrorMessage from './common/ErrorMessage'

type BulkActions = ReturnType<typeof useBulkOrderActions>

export function BulkOrderToolbar({ actions }: { actions: BulkActions }) {
  const { bulkError, bulkAvailable, bulkStatus, bulkStatusMessage, retryAvailability, selectedRows,
    bulkChecking, checkBulkRates, hasPendingSelection, hasLabelJob, setBulkOpen } = actions
  return (
    <>
      {bulkStatusMessage && (bulkStatus === 'unreachable'
        ? <ErrorMessage message={bulkStatusMessage} onRetry={retryAvailability} retryLabel="Retry bulk availability check" />
        : <p className="message" role="status">{bulkStatusMessage}</p>)}
      {bulkError && <ErrorMessage message={bulkError} />}
      {bulkAvailable && (selectedRows.length > 0 || hasLabelJob) && <div className="orders-toolbar">
        {selectedRows.length > 0 && <span>{selectedRows.length} selected on this page</span>}
        {hasLabelJob ? <button type="button" className="secondary-button" onClick={() => setBulkOpen('labels')}>View label job</button>
          : hasPendingSelection ? <>
            <button type="button" className="secondary-button" disabled={bulkChecking}
              onClick={() => void checkBulkRates(false)}>Bulk Generate Labels</button>
            <button type="button" className="secondary-button" disabled={bulkChecking}
              onClick={() => void checkBulkRates(true)}>Check rates</button>
            {bulkChecking && <span role="status">Loading selected orders…</span>}
          </> : <span>Select pending orders that need labels.</span>}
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
  const { bulkOpen, setBulkOpen, bulkStatusMessage, bulkAvailable, bulkLabelOrders, bulkReviewOnly,
    bulkQuotes, bulkReviewError, setHasLabelJob } = actions
  return (
    <>
      <BulkOrdersDialog kind="import" open={bulkOpen === 'import'} orders={[]} sellers={sellers}
        unavailableMessage={bulkStatusMessage} onClose={() => setBulkOpen(undefined)} onChanged={onChanged} />
      {bulkAvailable && <BulkOrdersDialog kind="labels" open={bulkOpen === 'labels'} orders={bulkLabelOrders} reviewOnly={bulkReviewOnly}
        sellers={sellers} rateResults={bulkQuotes} reviewError={bulkReviewError} onClose={() => setBulkOpen(undefined)} onChanged={onChanged}
        onJobPresenceChange={setHasLabelJob} />}
    </>
  )
}
