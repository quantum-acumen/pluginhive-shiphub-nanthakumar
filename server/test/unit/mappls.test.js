import { jest } from '@jest/globals'
import request from 'supertest'
import { createApp } from '../../app.js'
import { HttpError } from '../../errors.js'
import { createMapplsService } from '../../services/mappls.js'
import { validateShipmentDetails } from '../../services/shipmentDetails.js'

const place = {
  type: 'place',
  place: { id: 'MPTEST', name: 'First Street',
    address: { countryCode: 'IN', line: 'First Street', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' } },
}
const accepted = {
  id: 'MPTEST', label: 'First Street', description: '', street: 'First Street', city: 'Chennai',
  postalCode: '600001', region: 'Tamil Nadu', countryCode: 'IN',
}
const reply = (body, options) => Response.json(body, options)

function fixture(options = {}) {
  const reserve = jest.fn().mockResolvedValue(1)
  const fetchImpl = jest.fn().mockResolvedValue(reply({ items: [] }))
  const service = createMapplsService({ key: 'mpk_fixture', usage: { reserve }, fetchImpl, ...options })
  return { reserve, fetchImpl, service }
}

test('uses the World API key header and returns only explicit Indian address data', async () => {
  const { service, fetchImpl, reserve } = fixture()
  const international = { type: 'place', place: { ...place.place, address: { ...place.place.address, countryCode: 'FR' } } }
  const incomplete = { type: 'place', place: { id: 'MP2', name: 'A locality',
    address: { countryCode: 'IN', district: 'Do not use as a city', state: 'Tamil Nadu', pincode: 'wrong' } } }
  fetchImpl.mockResolvedValueOnce(reply({ items: [null, international, place, place, { type: 'query' }, incomplete] }))
  await expect(service.search(' First  Street ')).resolves.toEqual({ items: [accepted, {
    id: 'MP2', label: 'A locality', description: '', street: '', city: '', postalCode: '', region: 'Tamil Nadu', countryCode: 'IN',
  }], partial: false })
  const [url, options] = fetchImpl.mock.calls[0]
  expect(url.origin + url.pathname).toBe('https://api.mappls.world/v1/search/autosuggest')
  expect(url.searchParams.get('q')).toBe('First Street')
  expect(url.searchParams.get('region')).toBe('IN')
  expect(url.searchParams.has('key')).toBe(false)
  expect(options.headers).toEqual({ 'X-Mappls-Key': 'mpk_fixture', Accept: 'application/json' })
  expect(options.redirect).toBe('error')
  expect(reserve).toHaveBeenCalledWith(45_000)
})

test('rejects invalid input and refuses over-budget requests without calling the provider', async () => {
  const { service, reserve, fetchImpl } = fixture()
  await expect(service.search('ab')).rejects.toMatchObject({ code: 'INVALID_ADDRESS_SEARCH' })
  expect(reserve).not.toHaveBeenCalled()
  reserve.mockResolvedValueOnce(undefined)
  await expect(service.search('First Street')).rejects.toMatchObject({ code: 'ADDRESS_SEARCH_LIMITED', status: 429 })
  expect(fetchImpl).not.toHaveBeenCalled()
})

test('disables autocomplete for missing or non-publishable credentials without reserving requests', async () => {
  for (const [key, code] of [[null, 'ADDRESS_SEARCH_NOT_CONFIGURED'],
    ['msk_fixture', 'ADDRESS_SEARCH_KEY_TYPE'], ['invalid', 'ADDRESS_SEARCH_KEY_TYPE']]) {
    const { service, reserve, fetchImpl } = fixture({ key })
    await expect(service.search('First Street')).rejects.toMatchObject({ code, status: 503 })
    expect(reserve).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  }
})

test('backs off on provider 429 and opens the circuit on repeated provider failures', async () => {
  const { service, fetchImpl } = fixture({ now: () => 0 })
  fetchImpl.mockResolvedValueOnce(reply({}, { status: 429, headers: { 'Retry-After': '120' } }))
  await expect(service.search('First Street')).rejects.toMatchObject({ status: 429 })
  await expect(service.search('First Street')).rejects.toMatchObject({ status: 429 })
  expect(fetchImpl).toHaveBeenCalledTimes(1)

  const failure = fixture()
  failure.fetchImpl.mockImplementation(async () => reply({}, { status: 503 }))
  for (let attempt = 0; attempt < 4; attempt++) {
    await expect(failure.service.search('First Street')).rejects.toMatchObject({ code: 'ADDRESS_SEARCH_UNAVAILABLE' })
  }
  expect(failure.fetchImpl).toHaveBeenCalledTimes(3)
})

test('identifies a rejected key and avoids further upstream requests during its cooldown', async () => {
  let now = 0
  const { service, fetchImpl } = fixture({ now: () => now })
  fetchImpl.mockResolvedValueOnce(reply({}, { status: 403 }))
  await expect(service.search('Bangalore')).rejects.toMatchObject({ code: 'ADDRESS_SEARCH_KEY_REJECTED' })
  await expect(service.search('Bengaluru')).rejects.toMatchObject({ code: 'ADDRESS_SEARCH_KEY_REJECTED' })
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  now = 30_000
  await expect(service.search('Bengaluru')).resolves.toEqual({ items: [], partial: false })
})
test('times out and stops cancelled requests without returning suggestions', async () => {
  const { service, fetchImpl } = fixture({ timeoutMs: 5 })
  fetchImpl.mockImplementation(async (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  await expect(service.search('First Street')).rejects.toMatchObject({ code: 'ADDRESS_SEARCH_UNAVAILABLE' })
  const controller = new AbortController()
  controller.abort()
  await expect(service.search('First Street', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

test('protects the address route and gives each IP a bounded number of searches', async () => {
  const { service, fetchImpl } = fixture()
  fetchImpl.mockImplementation(async () => reply({ items: [place] }))
  const app = request(createApp({ addressSearch: service, authService: {
    authenticate: async (header) => {
      if (!header) throw new HttpError(401, 'UNAUTHORIZED', 'Sign in.')
      return { role: 'seller', sellerId: 'seller-one' }
    },
  } }))
  const endpoint = '/api/v1/addresses/suggestions'
  await app.post(endpoint).send({ query: 'First Street' }).expect(401)
  const search = (body) => app.post(endpoint).set('Authorization', 'Bearer fixture').send(body)
  await search({ query: 'First Street', country: 'FR' }).expect(400)
  await search({ query: 'First Street' }).expect('Cache-Control', 'private, no-store').expect(200, { items: [accepted], partial: false })
  for (let attempt = 0; attempt < 38; attempt++) await search({ query: 'First Street' }).expect(200)
  await search({ query: 'First Street' }).expect(429)
  expect(fetchImpl).toHaveBeenCalledTimes(39)
  await app.get('/api/v1/locations/pincode/600001').expect(404)
})

test('normalizes manually entered Indian addresses without Mappls and enforces PIN format', () => {
  const address = { name: 'Sender', street: 'First Street', street2: ' Flat 4 ', city: 'Chennai',
    region: 'Tamil Nadu', countryCode: 'IN', postalCode: '600001' }
  const input = { senderAddress: address, receiverAddress: address, productId: '65f1a2b3c4d5e6f7890a1234',
    productQuantity: 1, dimensions: { lengthCm: 10, widthCm: 10, heightCm: 10 } }
  expect(validateShipmentDetails(input).senderAddress.street2).toBe('Flat 4')
  expect(() => validateShipmentDetails({ ...input, senderAddress: { ...address, postalCode: '060001' } }))
    .toThrow(expect.objectContaining({ code: 'INVALID_PINCODE' }))
})
