import { HttpError } from '../errors.js'
import { isIndiaPin } from './shipmentDetails.js'

const ttlSeconds = 300
const cacheLimit = 512
export const locationNameKey = (name) => name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()

function unavailable() {
  return new HttpError(503, 'LOCATION_LOOKUP_UNAVAILABLE', 'Location verification is temporarily unavailable.')
}

export function createLocationService(repository, { redis, now = Date.now } = {}) {
  const cache = new Map()
  const pending = new Map()
  const redisCommands = () => redis?.isReady
    ? redis.withCommandOptions({ abortSignal: AbortSignal.timeout(500), rejectInFlight: true }) : undefined

  async function cached(key, load) {
    const local = cache.get(key)
    if (local?.expiresAt > now()) return local.value
    if (pending.has(key)) return pending.get(key)

    const task = (async () => {
      const redisKey = `shiphub:locations:v1:${key}`
      let entry
      try {
        const stored = await redisCommands()?.get(redisKey)
        if (stored) {
          const candidate = JSON.parse(stored)
          if (candidate?.value !== undefined && candidate.expiresAt > now()) entry = candidate
        }
      } catch { /* PostgreSQL remains available without Redis. */ }
      if (!entry) {
        let value
        try { value = await load() } catch (error) {
          if (error instanceof HttpError) throw error
          throw unavailable()
        }
        entry = { value, expiresAt: now() + ttlSeconds * 1000 }
        try { await redisCommands()?.set(redisKey, JSON.stringify(entry), { EX: ttlSeconds }) } catch { /* Cache is optional. */ }
      }
      cache.delete(key)
      if (cache.size >= cacheLimit) cache.delete(cache.keys().next().value)
      cache.set(key, entry)
      return entry.value
    })()
    pending.set(key, task)
    try { return await task } finally { pending.delete(key) }
  }

  async function pincode(pin) {
    if (!isIndiaPin(pin)) throw new HttpError(400, 'INVALID_PINCODE', 'Enter a valid six-digit Indian PIN code.')
    const locations = await cached(`pin:${pin}`, async () => {
      const records = await repository.postalLocations(pin)
      if (!records.length && !await repository.hasCatalogue()) throw unavailable()
      return records
    })
    if (!locations.length) throw new HttpError(404, 'PINCODE_NOT_FOUND', 'This PIN code was not found in the postal directory.')
    return { pincode: pin, locations }
  }

  async function validateAddress(address, label) {
    if (address?.countryCode !== 'IN') return
    let locations
    try { ({ locations } = await pincode(address.postalCode)) } catch (error) {
      if (error.code === 'PINCODE_NOT_FOUND') throw new HttpError(400, error.code, `${label} PIN code was not found in the postal directory.`)
      throw error
    }
    const states = locations.filter(({ state }) => locationNameKey(state) === locationNameKey(address.region))
    if (!states.length) throw new HttpError(400, 'PINCODE_MISMATCH', `${label} PIN code does not match the selected state.`)
    const offices = address.locality
      ? states.filter(({ locality }) => locality && locationNameKey(locality) === locationNameKey(address.locality)) : states
    if (!offices.length) {
      throw new HttpError(400, 'PINCODE_MISMATCH', `${label} post office does not match the selected PIN code and city.`)
    }
    const selectedCity = locationNameKey(address.city)
    if (offices.some(({ city }) => city && locationNameKey(city) === selectedCity)) return
    const stateId = states[0].stateId
    if (offices.some(({ city }) => !city) &&
        await cached(`city:${stateId}:${encodeURIComponent(selectedCity)}`, () => repository.hasCity(stateId, selectedCity))) {
      throw unavailable()
    }
    throw new HttpError(400, 'PINCODE_MISMATCH', `${label} PIN code and post office do not match the selected city.`)
  }

  return {
    pincode,
    states: () => cached('states', async () => {
      const states = await repository.states()
      if (!states.length) throw unavailable()
      return states
    }),
    async cities(stateId, search = '') {
      if (typeof stateId !== 'string' || !/^[1-9]\d{0,9}$/.test(stateId) || Number(stateId) > 2_147_483_647 ||
          typeof search !== 'string' || search.length > 80) {
        throw new HttpError(400, 'INVALID_LOCATION_FILTER', 'Select a valid state and enter up to 80 search characters.')
      }
      const query = locationNameKey(search)
      return cached(`cities:${stateId}:${encodeURIComponent(query)}`, () => repository.cities(Number(stateId), query))
    },
    async validateShipment({ senderAddress, receiverAddress }, { allowDraft = false } = {}) {
      // Check both addresses even when one lookup is unavailable. A known mismatch still blocks saving.
      const results = await Promise.allSettled([validateAddress(senderAddress, 'Sender'), validateAddress(receiverAddress, 'Receiver')])
      const error = results.find((result) => result.status === 'rejected' && result.reason.code !== 'LOCATION_LOOKUP_UNAVAILABLE')
        ?? (!allowDraft && results.find((result) => result.status === 'rejected'))
      if (error) throw error.reason
    },
  }
}
