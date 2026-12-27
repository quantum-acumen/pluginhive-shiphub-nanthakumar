import ErrorMessage from './common/ErrorMessage'
import { ApiError, errorMessage } from '../utils/errorHandler'
import { rateMoney, rateUnavailableMessage } from '../utils/rateDisplay'
import { memo, useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import {
  createShippingLabel,
  createShipmentManifest,
  getOrder,
  getCarrierRates,
  getShipment,
  getShipmentDocument,
  getCustomsDocument,
  markShipmentStatus,
  selectCarrierRate,
} from '../api/orders'
import {
  openShipmentDocumentTab,
  renderShippingLabel,
  renderShipmentManifest,
  renderStoredShippingLabel,
} from '../utils/shippingLabel'
import type {
  CarrierRate,
  CustomsDocumentType,
  PackageDimensions,
  ShippingOrder,
  ShippingShipment,
} from '../types/order'

interface FulfilmentPanelProps {
  order: ShippingOrder
  trackingRevision: number
  onOrderUpdated: (order: ShippingOrder) => void
  onLabelGenerated: (orderId: string) => void
}

import { defaultPackageDimensions } from '../utils/shipmentDraft'

type ManualShipmentStatus = 'PickedUp' | 'InTransit' | 'OutForDelivery' | 'Delivered'

const statusActions: Partial<Record<ShippingShipment['status'], [ManualShipmentStatus, string][]>> = {
  Manifested: [['PickedUp', 'Mark picked up']],
  PickedUp: [['InTransit', 'Mark in transit']],
  InTransit: [
    ['OutForDelivery', 'Mark out for delivery'],
    ['Delivered', 'Mark delivered'],
  ],
  OutForDelivery: [['Delivered', 'Mark delivered']],
  Exception: [['InTransit', 'Resume transit']],
}
const dimensionFields = [
  ['lengthCm', 'Length (cm)'],
  ['widthCm', 'Width (cm)'],
  ['heightCm', 'Height (cm)'],
] as const
const trackingTimeFormatter = new Intl.DateTimeFormat('en', {
  dateStyle: 'medium',
  timeStyle: 'short',
})
const trackingPollIntervalMs = 8000

function FulfilmentPanel({ order, trackingRevision, onOrderUpdated, onLabelGenerated }: FulfilmentPanelProps) {
  const [draftDimensions, setDimensions] = useState<PackageDimensions>(defaultPackageDimensions)
  const dimensions = order.dimensions ?? draftDimensions
  const [changingRate, setChangingRate] = useState(false)
  const cancelled = order.status === 'Cancelled'
  const [rates, setRates] = useState<CarrierRate[]>([])
  const [unavailableCarriers, setUnavailableCarriers] = useState<string[]>([])
  const [hasRequestedRates, setHasRequestedRates] = useState(false)
  const [shipment, setShipment] = useState<ShippingShipment | null>(null)
  const [shipmentLoading, setShipmentLoading] = useState(true)
  const [shipmentError, setShipmentError] = useState<string | null>(null)
  const [ratesLoading, setRatesLoading] = useState(false)
  const [selectingRate, setSelectingRate] = useState<string | null>(null)
  const [labelLoading, setLabelLoading] = useState(false)
  const [manifestLoading, setManifestLoading] = useState(false)
  const [statusLoading, setStatusLoading] = useState(false)
  const [documentLoading, setDocumentLoading] = useState<'label' | 'manifest' | null>(null)
  const [customsDocumentLoading, setCustomsDocumentLoading] = useState<CustomsDocumentType | null>(null)
  const [error, setError] = useState<string | null>(null)
  const events = shipment?.events
  const trackingActivity = useMemo(() => (
    events?.toSorted((left, right) => right.occurredAt.localeCompare(left.occurredAt)).map((event) => ({
      ...event,
      statusLabel: event.status.replace(/([a-z])([A-Z])/g, '$1 $2'),
      timeLabel: trackingTimeFormatter.format(new Date(event.occurredAt)),
    })) ?? []
  ), [events])
  const shipmentStatus = shipment?.status
  const shouldPoll = shipmentStatus !== undefined &&
    shipmentStatus !== 'Delivered' && shipmentStatus !== 'Cancelled' &&
    !shipmentLoading && !manifestLoading && !statusLoading

  async function downloadCustomsDocument(type: CustomsDocumentType) {
    setCustomsDocumentLoading(type)
    setError(null)
    try {
      const document = await getCustomsDocument(order.id, type)
      const url = URL.createObjectURL(new Blob([document.html], { type: 'text/html' }))
      const link = window.document.createElement('a')
      link.href = url
      link.download = document.fileName
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to download the customs document.'))
    } finally {
      setCustomsDocumentLoading(null)
    }
  }

  const refreshShipment = async () => {
    setShipmentLoading(true)
    setShipmentError(null)
    try {
      const [currentShipment, currentOrder] = await Promise.all([
        getShipment(order.id),
        getOrder(order.id),
      ])
      setShipment(currentShipment)
      onOrderUpdated(currentOrder)
    } catch (cause) {
      setShipmentError(errorMessage(cause, 'Unable to load shipment tracking.'))
    } finally {
      setShipmentLoading(false)
    }
  }

  useEffect(() => {
    let active = true
    getShipment(order.id)
      .then((result) => {
        if (active) setShipment(result)
      })
      .catch((cause: unknown) => {
        if (active) {
          setShipmentError(
            errorMessage(cause, 'Unable to load shipment tracking.'),
          )
        }
      })
      .finally(() => {
        if (active) setShipmentLoading(false)
      })
    return () => {
      active = false
    }
  }, [order.id, trackingRevision])

  useEffect(() => {
    if (!shouldPoll) return
    let active = true
    let timer: number

    async function poll() {
      try {
        const [currentShipment, currentOrder] = await Promise.all([
          getShipment(order.id),
          getOrder(order.id),
        ])
        if (active) {
          setShipmentError(null)
          setShipment(currentShipment)
          onOrderUpdated(currentOrder)
        }
      } catch {
        // Automatic refresh failures are retried on the next poll.
      } finally {
        if (active) timer = window.setTimeout(poll, trackingPollIntervalMs)
      }
    }

    timer = window.setTimeout(poll, trackingPollIntervalMs)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [onOrderUpdated, order.id, shouldPoll])

  // Rate Comparison Step 01 -> Start a quote request for this order and package dimensions.
  const requestRates = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setRatesLoading(true)
    setError(null)
    setRates([])
    setUnavailableCarriers([])
    try {
      const result = await getCarrierRates(order.id, dimensions)
      // Rate Comparison Step 07 -> Display quotes and identify carriers that could not return rates.
      setRates(result.rates)
      setUnavailableCarriers(result.unavailableCarriers.map(({ carrierCode, serviceName, reason }) =>
        `${serviceName ? `${carrierCode} / ${serviceName}` : carrierCode} — ${rateUnavailableMessage(reason)}`))
      setHasRequestedRates(true)
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to retrieve carrier rates.', true))
    } finally {
      setRatesLoading(false)
    }
  }

  // Rate Selection Step 01 -> Submit the user's chosen rate for server-side verification.
  const chooseRate = async (rateId: string) => {
    setSelectingRate(rateId)
    setError(null)
    try {
      const updated = await selectCarrierRate(order.id, rateId, dimensions , order.sellerId)
      onOrderUpdated(updated)
      // Rate Selection Step 06 -> Finish selection after handing the saved order back to the dashboard.
      setChangingRate(false)
      setRates([])
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to select this carrier rate.'))
    } finally {
      setSelectingRate(null)
    }
  }

  // Label Generation Step 01 -> Open the printable tab in the user gesture and request a shipping label.
  const generateLabel = async () => {
    let labelTab: Window | null = null
    setLabelLoading(true)
    setError(null)
    try {
      labelTab = openShipmentDocumentTab('parcel-label')
      const created = await createShippingLabel(order.id, order.sellerId)
      setShipment(created)
      onLabelGenerated(order.id)
      if (labelTab) {
        // Label Generation Step 08 -> Display the printable label using the shipment returned by the API.
        renderShippingLabel(labelTab, order, created)
      } else {
        setError('Label generated. Allow pop-ups, then choose “Open printable label” to view it.')
      }
    } catch (cause) {
      labelTab?.close()
      setError(errorMessage(cause, 'Unable to generate a shipping label.'))
      if (cause instanceof ApiError && cause.code === 'TRACKING_QUEUE_UNAVAILABLE') {
        onLabelGenerated(order.id)
        void refreshShipment()
      } else if (cause instanceof ApiError && cause.code === 'CARRIER_NOT_PERMITTED') {
        setChangingRate(true)
      } else if (cause instanceof ApiError && cause.code === 'ORDER_CHANGED_DURING_LABEL') {
        void refreshShipment()
      }
    } finally {
      setLabelLoading(false)
    }
  }

  // Manifest Step 01 -> Request a manifest and display the returned shipment, including replays.
  const generateManifest = async () => {
    setManifestLoading(true)
    setError(null)
    try {
      setShipment(await createShipmentManifest(order.id))
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to create the shipment manifest.'))
    } finally {
      setManifestLoading(false)
    }
  }

  // Pickup Step 01 -> Record a manual pickup or later milestone. Pickup is a status change, not a carrier booking.
  const markStatus = async (status: ManualShipmentStatus) => {
    setStatusLoading(true)
    setError(null)
    try {
      // Delivery Step 01 -> Submit the chosen milestone, including Delivered, through the shared status endpoint.
      const result = await markShipmentStatus(order.id, status)
      setShipment(result.shipment)
      // Delivery Step 04 -> Apply the returned order alongside the shipment status for a manual update.
      onOrderUpdated(result.order)
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to update shipment status.'))
    } finally {
      setStatusLoading(false)
    }
  }

  // Label Print Step 01 -> Open a browser tab for the label or manifest and request its preview.
  const openDocument = async (type: 'label' | 'manifest') => {
    if (!shipment) return
    let tab: Window | null = null
    setDocumentLoading(type)
    setError(null)
    try {
      tab = openShipmentDocumentTab(type === 'label' ? 'stored-label' : 'manifest')
      if (!tab) {
        setError('Your browser blocked the new tab. Allow pop-ups for ShipHub and try again.')
        return
      }
      const document = await getShipmentDocument(order.id, type)
      if (tab.closed) return
      if (type === 'label') {
        // Label Print Step 06 -> Render the stored label in the printable tab.
        renderStoredShippingLabel(tab, order, shipment, document)
      } else {
        renderShipmentManifest(tab, order, shipment, document)
      }
    } catch (cause) {
      if (tab && !tab.closed) tab.close()
      setError(errorMessage(cause, `Unable to open the shipment ${type}.`))
    } finally {
      setDocumentLoading(null)
    }
  }

  const openPrintableLabel = () => {
    if (!shipment) return
    setError(null)
    let labelTab: Window | null = null
    try {
      labelTab = openShipmentDocumentTab('parcel-label')
      if (!labelTab) {
        setError('Your browser blocked the new tab. Allow pop-ups for ShipHub and try again.')
        return
      }
      renderShippingLabel(labelTab, order, shipment)
    } catch (cause) {
      if (labelTab && !labelTab.closed) labelTab.close()
      setError(errorMessage(cause, 'Unable to open the printable shipping label.'))
    }
  }

  return (
    <section className="fulfilment-panel" aria-labelledby="fulfilment-heading">
      <div className="fulfilment-heading">
        <div>
          <p className="eyebrow">CARRIER &amp; TRACKING</p>
          <h2 id="fulfilment-heading">Shipment fulfilment</h2>
        </div>
        {shipment && (
          <button
            className="secondary-button"
            type="button"
            disabled={shipmentLoading}
            onClick={() => void refreshShipment()}
          >
            {shipmentLoading ? 'Refreshing…' : 'Refresh tracking'}
          </button>
        )}
      </div>

      {shipmentLoading && <p className="message" role="status">Loading shipment…</p>}
      {shipmentError && (
        <ErrorMessage message={shipmentError} onRetry={() => void refreshShipment()} />
      )}

      {!shipmentLoading && shipment && (
        <div className="shipment-card" aria-live="polite">
          <div className="shipment-summary">
            <div>
              <span className="field-label">Tracking number</span>
              <strong>{shipment.trackingNumber}</strong>
            </div>
            <span className={`status status-${shipment.status.toLowerCase()}`}>
              {shipment.status.replace(/([a-z])([A-Z])/g, '$1 $2')}
            </span>
          </div>
          <dl className="detail-grid shipment-details">
            <div><dt>Carrier</dt><dd>{shipment.carrierName} · {shipment.serviceName}</dd></div>
            <div><dt>Last updated</dt><dd>{trackingTimeFormatter.format(new Date(shipment.updatedAt))}</dd></div>
            <div><dt>Label reference</dt><dd>{shipment.labelReference}</dd></div>
            {shipment.customsDocuments?.map(({ type, title }) => (
              <button key={type} className="secondary-button" type="button"
                disabled={customsDocumentLoading !== null} onClick={() => void downloadCustomsDocument(type)}>
                {customsDocumentLoading === type ? 'Downloading…' : `Download ${title.toLowerCase()}`}
              </button>
            ))}
            {shipment.manifestReference && (
              <div><dt>Manifest</dt><dd>{shipment.manifestReference}</dd></div>
            )}
            <div>
              <dt>Shipping cost</dt>
              <dd>{rateMoney(shipment.price, shipment.currency)}</dd>
            </div>
            {order.selectedRate?.pricingBreakdown?.estimatedDutiesAndTaxes != null && <div>
              <dt>Estimated duties and taxes</dt>
              <dd>{rateMoney(order.selectedRate.pricingBreakdown.estimatedDutiesAndTaxes, shipment.currency)}</dd>
            </div>}
          </dl>
          <h3>Tracking activity</h3>
          {trackingActivity.length ? (
            <ol className="tracking-events">
              {trackingActivity.map((event) => (
                <li key={event.eventId}>
                  <strong>{event.statusLabel}{event.historical ? ' (received late)' : ''}</strong>
                  {event.message && <span>{event.message}</span>}
                  <time dateTime={event.occurredAt}>
                    {event.timeLabel}
                  </time>
                </li>
              ))}
            </ol>
          ) : (
            <p className="muted-copy">No carrier tracking updates yet.</p>
          )}
          <div className="shipment-actions">
            <button
              className="secondary-button"
              type="button"
              onClick={openPrintableLabel}
            >
              Open printable label
            </button>
            {/* <button
              className="secondary-button"
              type="button"
              disabled={documentLoading !== null}
              onClick={() => void openDocument('label')}
            >
              {documentLoading === 'label' ? 'Preparing label…' : 'Open stored label'}
              
            </button> */}
            {shipment.customsDocuments?.map(({ type, title }) => (
              <button key={type} className="secondary-button" type="button"
                disabled={customsDocumentLoading !== null} onClick={() => void downloadCustomsDocument(type)}>
                {customsDocumentLoading === type ? 'Downloading…' : `Download ${title.toLowerCase()}`}
              </button>
            ))}
            {shipment.manifestReference && (
              <button
                className="secondary-button"
                type="button"
                disabled={documentLoading !== null}
                onClick={() => void openDocument('manifest')}
              >
                {documentLoading === 'manifest' ? 'Preparing manifest…' : 'Open manifest'}
              </button>
            )}
            {!cancelled && shipment.status === 'LabelCreated' && (
              <button
                className="create-button"
                type="button"
                disabled={manifestLoading}
                onClick={() => void generateManifest()}
              >
                {manifestLoading ? 'Creating manifest…' : 'Create manifest'}
              </button>
            )}
            {!cancelled && (statusActions[shipment.status] ?? []).map(([status, label]) => (
              <button
                className="create-button"
                type="button"
                key={status}
                disabled={statusLoading}
                onClick={() => void markStatus(status)}
              >
                {statusLoading ? 'Updating…' : label}
              </button>
            ))}
          </div>
        </div>
      )}

      {cancelled && <p className="message">Cancelled orders cannot be fulfilled.</p>}
      {!cancelled && order.status === 'Pending' && !shipmentLoading && !shipment && !shipmentError && (
        <>
          {order.selectedRate && !changingRate ? (
            <div className="selected-rate">
              <div>
                <span className="field-label">Selected service</span>
                <strong>
                  {order.selectedRate.carrierName} · {order.selectedRate.serviceName}
                </strong>
                <RateCharges rate={order.selectedRate} />
                <span>
                  {order.selectedRate.estimatedDeliveryDays} day
                  {order.selectedRate.estimatedDeliveryDays === 1 ? '' : 's'}
                </span>
              </div>
              <button
                className="create-button"
                type="button"
                disabled={labelLoading}
                onClick={() => void generateLabel()}
              >
                {labelLoading ? 'Generating label…' : 'Generate shipping label'}
              </button>
              {!order.shippingLabelGenerated && (
                <button className="secondary-button" type="button" disabled={labelLoading} onClick={() => setChangingRate(true)}>
                  Change carrier rate
                </button>
              )}
            </div>
          ) : (
            <form className="dimensions-form" onSubmit={requestRates}>
              <div className="dimension-fields">
                {dimensionFields.map(([field, label]) => (
                  <label key={field} htmlFor={`${field}-${order.id}`}>
                    {label}
                    <input
                      id={`${field}-${order.id}`}
                      type="number"
                      min="0.01"
                      max="300"
                      step="any"
                      readOnly={Boolean(order.dimensions)}
                      required
                      value={dimensions[field]}
                      onChange={(event) =>
                        setDimensions((current) => ({
                          ...current,
                          [field]: Number(event.target.value),
                        }))
                      }
                    />

                  </label>
                ))}
                <button
                  className="create-button"
                  type="submit"
                  disabled={ratesLoading}
                >
                  {ratesLoading ? 'Comparing rates…' : 'Compare rates'}
                </button>
              </div>
              {rates.length === 0 && !ratesLoading && unavailableCarriers.length === 0 && (
                <p className="muted-copy">
                  {hasRequestedRates
                    ? 'No carrier services can deliver this shipment with those details.'
                    : 'Compare rates to see available carrier services and prices.'}
                </p>
              )}
              {unavailableCarriers.length > 0 && <ErrorMessage
                type="warning"
                message={unavailableCarriers.join('. ') + '.'}
              />}
              {rates.length > 0 && (
                <ul className="rate-list">
                  {rates.map((rate) => (
                    <li key={rate.rateId} className="rate-card">
                      <div>
                        <strong>{rate.carrierName} · {rate.serviceName}</strong>
                        <span>
                          {rate.estimatedDeliveryDays} day
                          {rate.estimatedDeliveryDays === 1 ? '' : 's'}
                        </span>
                      </div>
                      <RateCharges rate={rate} />
                      <button
                        className="secondary-button"
                        type="button"
                        disabled={selectingRate !== null}
                        onClick={() => void chooseRate(rate.rateId)}
                      >
                        {selectingRate === rate.rateId ? 'Selecting…' : 'Select'}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </form>
          )}
        </>
      )}
      {error && <ErrorMessage message={error} />}
    </section>
  )
}

function RateCharges({ rate }: { rate: CarrierRate }) {
  const { surcharge, customsProcessingFee, estimatedDutiesAndTaxes } = rate.pricingBreakdown ?? {}
  return <div>
    <strong>Shipping {rateMoney(rate.price, rate.currency)}</strong>
    {!!surcharge && <span>Includes surcharge {rateMoney(surcharge, rate.currency)}</span>}
    {!!customsProcessingFee && <span>Includes customs processing {rateMoney(customsProcessingFee, rate.currency)}</span>}
    {estimatedDutiesAndTaxes != null && <span>Estimated duties and taxes {rateMoney(estimatedDutiesAndTaxes, rate.currency)}</span>}
  </div>
}

export default memo(FulfilmentPanel)
