import { useEffect, useState } from 'react'
import { getPermittedCarriers } from '../api/references'
import type { PermittedCarrier } from '../api/references'
import { errorMessage } from '../utils/errorHandler'
import ErrorMessage from './common/ErrorMessage'

export default function SellerCarriersPanel() {
  const [carriers, setCarriers] = useState<PermittedCarrier[]>()
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const [search, setSearch] = useState('')

  useEffect(() => {
    let active = true
    getPermittedCarriers(revision).then((items) => {
      if (active) setCarriers(items)
    }).catch((cause: unknown) => {
      if (active) setError(errorMessage(cause, 'Unable to load your carriers.'))
    })
    return () => { active = false }
  }, [revision])

  const query = search.trim().toLowerCase()
  const visible = carriers?.filter(({ name, code, services }) =>
    [name, code, ...services.map((service) => service.name)].some((value) => value.toLowerCase().includes(query)))

  return (
    <section className="seller-carriers" aria-labelledby="permitted-carriers-heading">
      <div className="seller-carriers-heading">
        <h1 id="permitted-carriers-heading">Your carriers</h1>
        {carriers && <span className="seller-carrier-count">{carriers.length} assigned {carriers.length === 1 ? 'carrier' : 'carriers'}</span>}
      </div>
      {error ? <ErrorMessage message={error} onRetry={() => {
        setError('')
        setRevision((current) => current + 1)
      }} /> : !carriers ? <p className="message" role="status">Loading carriers…</p>
        : !carriers.length ? <p className="message">No active carriers are assigned to your account. Contact an administrator to request access.</p>
        : <>
          {carriers.length > 1 && <label className="seller-carriers-search">
            Search carriers
            <input type="search" value={search} placeholder="Search by carrier or service…" onChange={(event) => setSearch(event.target.value)} />
          </label>}
          {visible?.length ? <ul className="seller-carrier-list">
            {visible.map((carrier) => <li key={carrier.id}>
              <CarrierCard carrier={carrier} />
            </li>)}
          </ul> : <p className="message">No carriers match your search.</p>}
        </>}
    </section>
  )
}

function CarrierCard({ carrier }: { carrier: PermittedCarrier }) {
  const initials = carrier.name.trim().split(/\s+/).slice(0, 2).map((word) => [...word][0]?.toUpperCase()).join('')
  return <article className="seller-carrier-card">
    <div className="seller-carrier-title">
      <span className="seller-carrier-initials" aria-hidden="true">{initials}</span>
      <h2>{carrier.name}</h2>
      <span className="seller-carrier-active">Active</span>
    </div>
    <dl className="seller-carrier-summary">
      <div><dt>Services</dt><dd>{carrier.services.length}</dd></div>
      <div><dt>Configuration</dt><dd>Admin managed</dd></div>
    </dl>
    {carrier.services.length ? <details className="seller-carrier-services">
      <summary><span className="seller-services-show">View services</span><span className="seller-services-hide">Hide services</span></summary>
      <table aria-label={`${carrier.name} services`}>
        <thead><tr><th scope="col">Service</th><th scope="col">Delivery</th><th scope="col">Max weight</th><th scope="col">Currency</th></tr></thead>
        <tbody>{carrier.services.map((service) => (
          <tr key={service.id}>
            <th scope="row">{service.name}</th>
            <td>{service.minimumDeliveryDays === service.maximumDeliveryDays
              ? service.minimumDeliveryDays : `${service.minimumDeliveryDays}–${service.maximumDeliveryDays}`} {service.maximumDeliveryDays === 1 ? 'day' : 'days'}</td>
            <td>{service.maximumWeightKg} kg</td>
            <td>{service.currencies.join(', ')}</td>
          </tr>
        ))}</tbody>
      </table>
    </details> : <p className="seller-carrier-empty">No active domestic services are configured.</p>}
  </article>
}
