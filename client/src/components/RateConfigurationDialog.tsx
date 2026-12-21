import { useEffect, useRef, useState } from 'react'
import type { Carrier } from '../api/references'
import { getCarrierRateCard } from '../api/rateConfigurations'
import type { CarrierRateCard } from '../api/rateConfigurations'
import { errorMessage } from '../utils/errorHandler'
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
        <div>
          <h2 id="rate-dialog-title">Rate configuration</h2>
          <p>{carrier.name} · {carrier.carrierCode || carrier.code}</p>
        </div>
        <button type="button" className="secondary-button" onClick={onClose}>Close</button>
      </div>
      {rateCardError && <ErrorMessage title="Could not load the default rate." message={rateCardError} />}
      <CarrierBaseRatePanel carrierId={carrier.id} defaultCard={rateCard} />
    </dialog>
  )
}
