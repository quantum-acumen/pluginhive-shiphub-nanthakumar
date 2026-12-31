import { useEffect, useId, useRef, useState } from 'react'
import type { CityResult, LocationChoice, PinResult } from '../api/locations'
import { useLocationLookup } from '../hooks/useLocationLookup'
import type { ShippingAddress } from '../types/order'
import { ApiError } from '../utils/errorHandler'

const base = '/api/v1/locations'
const validPin = /^[1-9][0-9]{5}$/
const key = (value?: string | null) => (value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()

export default function IndianLocationFields({ value, onChange }: {
  value: ShippingAddress
  onChange: (address: ShippingAddress) => void
}) {
  const id = useId()
  const postalCode = value.postalCode ?? ''
  const [autoPin, setAutoPin] = useState<string>()
  const automatic = useRef({ state: false, city: false })
  const current = useRef({ value, onChange })
  useEffect(() => { current.current = { value, onChange } }, [value, onChange])

  const states = useLocationLookup<LocationChoice[]>(`${base}/states`, 0)
  const lookup = useLocationLookup<PinResult>(validPin.test(postalCode) ? `${base}/pincode/${postalCode}` : null)
  const locations = lookup?.data?.locations ?? []
  const region = key(value.region)
  const state = states?.data?.find(({ name }) => key(name) === region)
    ?? locations.find(({ state }) => key(state) === region)
  const stateId = state && ('id' in state ? state.id : state.stateId)
  const search = value.city.trim()
  const cities = useLocationLookup<CityResult>(stateId ? `${base}/cities?stateId=${stateId}&q=${encodeURIComponent(search)}` : null)
  const matchingState = locations.filter(({ state }) => key(state) === region)
  const matchingCity = matchingState.filter(({ city }) => city && key(city) === key(value.city))
  const pinCities = [...new Set(matchingState.flatMap(({ city }) => city ? [city] : []))]
  const cityChoices = [...new Set([
    ...pinCities,
    ...(cities?.data?.cities.map(({ name }) => name) ?? []),
  ])]
  const stateChoices = [...new Set([...(states?.data?.map(({ name }) => name) ?? []), ...locations.map(({ state }) => state)])]

  useEffect(() => {
    if (!autoPin || lookup?.data?.pincode !== autoPin || current.current.value.postalCode !== autoPin) return
    const address = current.current.value
    const candidates = lookup.data.locations
    const statesForPin = [...new Set(candidates.map(({ state }) => state))]
    const selectedState = address.region || (statesForPin.length === 1 ? statesForPin[0] : '')
    const citiesForState = [...new Set(candidates.flatMap(({ city, state }) => city && key(state) === key(selectedState) ? [city] : []))]
    const selectedCity = address.city || (citiesForState.length === 1 ? citiesForState[0] : '')
    if (selectedState !== (address.region ?? '') || selectedCity !== address.city) {
      automatic.current = { state: !address.region && !!selectedState, city: !address.city && !!selectedCity }
      current.current.onChange({ ...address, region: selectedState, city: selectedCity })
    }
  }, [autoPin, lookup?.data])

  let message = ''
  if (postalCode && !validPin.test(postalCode)) message = 'Enter a six-digit PIN code.'
  else if (lookup?.error) {
    message = lookup.error instanceof ApiError && lookup.error.code === 'PINCODE_NOT_FOUND'
      ? 'This PIN code was not found. Check it and try again.'
      : 'Automatic location detection is unavailable. Select the state and city manually.'
  } else if (locations.length && ((region && !matchingState.length) ||
    (value.city && !matchingCity.length && matchingState.every(({ city }) => city)))) {
    message = 'The PIN code does not match the selected state or city.'
  } else if (value.locality && !matchingCity.some(({ locality }) => key(locality) === key(value.locality))) {
    message = 'This post office could not be verified for the selected city and PIN code.'
  } else if (!value.city && pinCities.length > 1) {
    message = 'Choose the city, town or village for this PIN code.'
  } else if (locations.length && region && !matchingCity.length && matchingState.some(({ city }) => !city)) {
    message = 'Some city mappings are unavailable for this PIN. Select your city to check it.'
  }

  return <>
    <label data-field="postalCode"><span>PIN code</span>
      <input value={postalCode} pattern="[1-9][0-9]{5}" required maxLength={6} inputMode="numeric" autoComplete="off"
        onChange={(event) => {
          const pin = event.target.value
          const address = { ...value, postalCode: pin, locality: undefined,
            region: automatic.current.state ? '' : value.region, city: automatic.current.state || automatic.current.city ? '' : value.city }
          automatic.current = { state: false, city: false }
          setAutoPin(pin)
          onChange(address)
        }} />
    </label>
    <label data-field="region"><span>State or union territory</span>
      <input required maxLength={120} list={`${id}-states`} value={value.region ?? ''} autoComplete="off"
        onChange={(event) => {
          setAutoPin(undefined)
          automatic.current = { state: false, city: false }
          onChange({ ...value, region: event.target.value, city: '', locality: undefined })
        }} />
      <datalist id={`${id}-states`}>{stateChoices.map((name) => <option key={name} value={name} />)}</datalist>
    </label>
    <label data-field="city"><span>City, town or village</span>
      <input required maxLength={120} list={`${id}-cities`} value={value.city} autoComplete="off"
        disabled={!region || (!!states?.data && !stateId)}
        onChange={(event) => {
          setAutoPin(undefined)
          automatic.current.city = false
          onChange({ ...value, city: event.target.value, locality: undefined })
        }} />
      <datalist id={`${id}-cities`}>{cityChoices.map((name) => <option key={name} value={name} />)}</datalist>
      {cities?.data?.hasMore && <small>Type to find more places.</small>}
    </label>
    {message && <small className="location-message" role="status">{message}</small>}
  </>
}
