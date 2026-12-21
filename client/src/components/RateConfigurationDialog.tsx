import { useEffect, useRef, useState } from 'react'
import type { Carrier } from '../api/references'
import { getCarrierRateCard } from '../api/rateConfigurations'
import type { CarrierRateCard } from '../api/rateConfigurations'
import { errorMessage } from '../utils/errorHandler'
import { rateMoney } from '../utils/rateDisplay'
import CarrierBaseRatePanel from './CarrierBaseRatePanel'
import ErrorMessage from './common/ErrorMessage'

export default function RateConfigurationDialog({ carrier, onClose }: { carrier: Carrier; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [rateCard, setRateCard] = useState<CarrierRateCard>()
  const [rateCardError, setRateCardError] = useState('')

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => { element?.close() }
  }, [])

  useEffect(() => {
    let current = true
    getCarrierRateCard(carrier.id).then((data) => {
      if (current) setRateCard(data)
    }).catch((error: unknown) => {
      if (current) setRateCardError(errorMessage(error, 'Unable to load the carrier rate card.'))
    })
    return () => { current = false }
  }, [carrier.id])

  return (
    <dialog className="rate-dialog" ref={dialog} aria-labelledby="rate-dialog-title" onCancel={(event) => {
      event.preventDefault()
      onClose()
    }}>
      <div className="rate-dialog-header">
        <h2 id="rate-dialog-title">{carrier.name} rate configuration</h2>
        <button type="button" className="secondary-button" onClick={onClose}>Close</button>
      </div>
      {rateCard && rateCard?.serviceName && rateCard.currency ? (
        <section className="carrier-rate-summary" aria-labelledby="carrier-rate-title">
          <div className="carrier-rate-heading">
            <h3 id="carrier-rate-title">{rateCard.serviceName}</h3>
            <span>Default rate card</span>
          </div>
          <dl>
            <div><dt>Base price</dt><dd>{rateCard.basePrice == null ? '—' : rateMoney(rateCard.basePrice, rateCard.currency)}</dd></div>
            <div><dt>Price per kg</dt><dd>{rateCard.pricePerKg == null ? '—' : rateMoney(rateCard.pricePerKg, rateCard.currency)}</dd></div>
            <div><dt>Volumetric factor</dt><dd>{rateCard.volumetricFactor}</dd></div>
            <div><dt>Estimated delivery</dt><dd>{rateCard.deliveryDays} {rateCard.deliveryDays === 1 ? 'day' : 'days'}</dd></div>
            <div><dt>Maximum chargeable weight</dt><dd>{rateCard.maximumWeightKg} kg</dd></div>
          </dl>
        </section>
      ) : rateCardError ? (
        <ErrorMessage title="Could not load the carrier rate card." message={rateCardError} />
      ) : !rateCard && <p className="message" role="status">Loading carrier rate card…</p>}
      <CarrierBaseRatePanel carrierId={carrier.id} defaultCard={rateCard} />
    </dialog>
  )
}
