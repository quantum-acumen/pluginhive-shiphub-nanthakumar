import { memo, useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import {
  createShippingLabel,
  createShipmentManifest,
  getOrder,
  getCarrierRates,
  getShipment,
  getShipmentDocument,
  markShipmentStatus,
  selectCarrierRate,
} from '../api/orders'
import { ApiError } from '../api/request'
import {
  openShipmentDocumentTab,
  renderShippingLabel,
  renderShipmentManifest,
  renderStoredShippingLabel,
} from '../utils/shippingLabel'
import type {
  CarrierRate,
  PackageDimensions,
  ShippingOrder,
  ShippingShipment,
} from '../types/order'

interface FulfilmentPanelProps {
  order: ShippingOrder
  onOrderUpdated: (order: ShippingOrder) => void
  onLabelGenerated: (orderId: string) => void
}

const initialDimensions: PackageDimensions = {
  lengthCm: 30,
  widthCm: 20,
  heightCm: 10,
}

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

function errorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback
  if (error instanceof ApiError && error.details?.length) {
    return `${error.message} ${error.details.join(' ')}`
  }
  return error.message
}

function FulfilmentPanel({ order, onOrderUpdated, onLabelGenerated }: FulfilmentPanelProps) {
  const [dimensions, setDimensions] =
    useState<PackageDimensions>(initialDimensions)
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
  const [error, setError] = useState<string | null>(null)
  const events = shipment?.events
  const trackingActivity = useMemo(() => (
    events?.toReversed().map((event) => ({
      ...event,
      statusLabel: event.status.replace(/([a-z])([A-Z])/g, '$1 $2'),
      timeLabel: trackingTimeFormatter.format(new Date(event.occurredAt)),
    })) ?? []
  ), [events])
  const shipmentStatus = shipment?.status
  const shouldPoll = shipmentStatus !== undefined &&
    shipmentStatus !== 'Delivered' && shipmentStatus !== 'Cancelled' &&
    !shipmentLoading && !manifestLoading && !statusLoading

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
  }, [order.id])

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
      setUnavailableCarriers(result.unavailableCarriers.map(({ carrierCode }) => carrierCode))
      setHasRequestedRates(true)
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to retrieve carrier rates.'))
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
    const labelTab = openShipmentDocumentTab('parcel-label')
    setLabelLoading(true)
    setError(null)
    try {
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
    const tab = openShipmentDocumentTab(type === 'label' ? 'stored-label' : 'manifest')
    if (!tab) {
      setError('Your browser blocked the new tab. Allow pop-ups for ShipHub and try again.')
      return
    }
    setDocumentLoading(type)
    setError(null)
    try {
      const document = await getShipmentDocument(order.id, type)
      if (tab.closed) return
      if (type === 'label') {
        // Label Print Step 06 -> Render the stored label in the printable tab.
        renderStoredShippingLabel(tab, order, shipment, document)
      } else {
        renderShipmentManifest(tab, order, shipment, document)
      }
    } catch (cause) {
      if (!tab.closed) tab.close()
      setError(errorMessage(cause, `Unable to open the shipment ${type}.`))
    } finally {
      setDocumentLoading(null)
    }
  }

  const openPrintableLabel = () => {
    if (!shipment) return
    const labelTab = openShipmentDocumentTab('parcel-label')
    if (!labelTab) {
      setError('Your browser blocked the new tab. Allow pop-ups for ShipHub and try again.')
      return
    }
    renderShippingLabel(labelTab, order, shipment)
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
        <div className="message error" role="alert">
          <p>{shipmentError}</p>
          <button
            className="secondary-button"
            type="button"
            disabled={shipmentLoading}
            onClick={() => void refreshShipment()}
          >
            Retry
          </button>
        </div>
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
            <div><dt>Label reference</dt><dd>{shipment.labelReference}</dd></div>
            {shipment.manifestReference && (
              <div><dt>Manifest</dt><dd>{shipment.manifestReference}</dd></div>
            )}
            <div>
              <dt>Shipping cost</dt>
              <dd>{shipment.currency} {shipment.price.toFixed(2)}</dd>
            </div>
          </dl>
          <h3>Tracking activity</h3>
          {trackingActivity.length ? (
            <ol className="tracking-events">
              {trackingActivity.map((event) => (
                <li key={event.eventId}>
                  <strong>{event.statusLabel}</strong>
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
                <span>
                  {order.selectedRate.currency} {order.selectedRate.price.toFixed(2)}
                  {' · '}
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
                      min="0.1"
                      max="300"
                      step="0.1"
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
              {rates.length === 0 && !ratesLoading && (
                <p className="muted-copy">
                  {unavailableCarriers.length
                    ? `Carrier unavailable: ${unavailableCarriers.join(', ')}. Please try again shortly.`
                    : hasRequestedRates
                    ? 'No carrier services can deliver this shipment with those details.'
                    : 'Compare rates to see available carrier services and prices.'}
                </p>
              )}
              {rates.length > 0 && unavailableCarriers.length > 0 && (
                <p className="muted-copy" role="status">
                  Showing available rates. Temporarily unavailable: {unavailableCarriers.join(', ')}.
                </p>
              )}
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
                      <strong>{rate.currency} {rate.price.toFixed(2)}</strong>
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
      {error && <p className="message error" role="alert">{error}</p>}
    </section>
  )
}

export default memo(FulfilmentPanel)
