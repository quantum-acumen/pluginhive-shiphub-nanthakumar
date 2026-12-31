import { jest } from '@jest/globals'
import request from 'supertest'
import { createApp } from '../../app.js'
import { HttpError } from '../../errors.js'
import { createLocationService } from '../../services/locations.js'
import { createRateService } from '../../services/rateService.js'
import { createOrder } from '../../services/orderService.js'

const state = { id: 1, name: 'Tamil Nadu' }
const city = { id: 2, name: 'Chennai' }
const address = { name: 'Customer', street: 'Main Street', countryCode: 'IN', region: state.name, city: city.name, postalCode: '600001' }
const records = ['Chennai GPO', 'Flower Bazaar'].map((locality) => ({
  stateId: state.id, state: state.name, cityId: city.id, city: city.name, locality,
}))

function fixture(redis) {
  const repository = {
    states: jest.fn(async () => [state]),
    cities: jest.fn(async (id) => ({ cities: id === state.id ? [city] : [], hasMore: false })),
    postalLocations: jest.fn(async (pin) => pin === '600001' ? records : []),
    hasCatalogue: jest.fn(async () => true),
    hasCity: jest.fn(async (id, name) => id === state.id && name === 'chennai'),
  }
  return { repository, locations: createLocationService(repository, { redis }) }
}

test('protects location endpoints and returns state-filtered cities and multiple post offices', async () => {
  const { locations, repository } = fixture()
  const app = request(createApp({ locations, authService: { authenticate: async (header) => {
    if (!header) throw new HttpError(401, 'UNAUTHORIZED', 'Sign in.')
    return { role: 'seller', sellerId: 'seller-one' }
  } } }))
  const base = '/api/v1/locations'
  await app.get(`${base}/states`).expect(401)
  const get = (path) => app.get(base + path).set('Authorization', 'Bearer session')
  await get('/states').expect(200, [state])
  await get('/cities?stateId=1&q=Chen').expect(200, { cities: [city], hasMore: false })
  await get('/cities?stateId=3').expect(200, { cities: [], hasMore: false })
  expect(repository.cities).toHaveBeenCalledWith(1, 'chen')
  await get('/cities?stateId=1&stateId=2').expect(400)
  await get('/pincode/600001').expect(200, { pincode: '600001', locations: records })
  await get('/pincode/060001').expect(400)
  await get('/pincode/600002').expect(404)
})

test('deduplicates PIN lookups and rejects city, state and locality mismatches', async () => {
  const { locations, repository } = fixture()
  await locations.validateShipment({ senderAddress: address, receiverAddress: { ...address, locality: 'Flower Bazaar' } })
  expect(repository.postalLocations).toHaveBeenCalledTimes(1)
  for (const mismatch of [{ city: 'Madurai' }, { region: 'Kerala' }, { locality: 'Another Office' }]) {
    await expect(locations.validateShipment({ senderAddress: { ...address, ...mismatch } }, { allowDraft: true }))
      .rejects.toMatchObject({ code: 'PINCODE_MISMATCH' })
  }
  await locations.validateShipment({ senderAddress: { ...address, countryCode: 'US' } })
  await locations.validateShipment({ origin: 'Legacy city only' })
})

test('allows only unavailable verification as a draft and stops enquiries before carrier availability', async () => {
  const { locations, repository } = fixture()
  repository.postalLocations.mockRejectedValue(new Error('database timeout'))
  const order = { id: '65f1a2b3c4d5e6f7890a1234', status: 'Pending', sellerId: 'seller-one', senderAddress: address,
    dimensions: { lengthCm: 30, widthCm: 20, heightCm: 10 } }
  await expect(locations.validateShipment(order, { allowDraft: true })).resolves.toBeUndefined()
  const listPermittedCarriers = jest.fn()
  const rates = createRateService({ locations, orderService: { getOrder: async () => order }, listPermittedCarriers })
  await expect(rates.getRates(order.id, undefined, order.sellerId)).rejects.toMatchObject({ code: 'LOCATION_LOOKUP_UNAVAILABLE' })
  await expect(rates.validateForLabel({ ...order, selectedRate: { dimensions: order.dimensions } }))
    .rejects.toMatchObject({ code: 'LOCATION_LOOKUP_UNAVAILABLE' })
  expect(listPermittedCarriers).not.toHaveBeenCalled()
})

test('rejects direct requests with invalid Indian addresses before inserting an order', async () => {
  const { locations } = fixture()
  const repo = { create: jest.fn() }
  const http = request(createApp({ authService: { authenticate: async () => ({ role: 'seller', sellerId: 'seller-one' }) },
    orderService: { createOrder: (input, key, _repo, sellerId) => createOrder(input, key, repo, sellerId, undefined, locations) },
  }))
  const draft = { customerName: 'Customer', origin: address.city, destination: address.city, senderAddress: address, receiverAddress: address,
    productId: '65f1a2b3c4d5e6f7890a1234', productQuantity: 1,
    dimensions: { lengthCm: 30, widthCm: 20, heightCm: 10 }, shipmentDate: '2027-01-01', estimatedDelivery: '2027-01-02',
    weightKg: 1, packageCount: 1,
  }
  for (const [invalid, code] of [[{ city: 'Madurai' }, 'PINCODE_MISMATCH'], [{ postalCode: '600002' }, 'PINCODE_NOT_FOUND'],
    [{ postalCode: '60' }, 'INVALID_PINCODE']]) {
    const result = await http.post('/api/v1/orders').send({ ...draft, receiverAddress: { ...address, ...invalid } }).expect(400)
    expect(result.body.error.code).toBe(code)
  }
  expect(repo.create).not.toHaveBeenCalled()
})

test('uses shared Redis hits and falls back to PostgreSQL on misses and Redis errors', async () => {
  const commands = { get: jest.fn().mockResolvedValue(null), set: jest.fn() }
  const redis = { isReady: true, withCommandOptions: jest.fn(() => commands) }
  const miss = fixture(redis)
  await miss.locations.pincode('600001')
  expect(miss.repository.postalLocations).toHaveBeenCalledTimes(1)
  expect(commands.set).toHaveBeenCalledWith('shiphub:locations:v1:pin:600001', expect.any(String), { EX: 300 })
  const [, stored] = commands.set.mock.calls[0]
  expect(JSON.parse(stored)).toMatchObject({ value: records, expiresAt: expect.any(Number) })
  commands.get.mockResolvedValueOnce(stored)
  const hit = fixture(redis)
  await hit.locations.pincode('600001')
  expect(hit.repository.postalLocations).not.toHaveBeenCalled()
  commands.get.mockResolvedValueOnce(JSON.stringify({ value: [], expiresAt: Date.now() - 1 }))
  const expired = fixture(redis)
  await expect(expired.locations.pincode('600001')).resolves.toMatchObject({ locations: records })
  expect(expired.repository.postalLocations).toHaveBeenCalledTimes(1)
  commands.get.mockRejectedValueOnce(new Error('Redis unavailable'))
  commands.set.mockRejectedValueOnce(new Error('Redis unavailable'))
  const offline = fixture(redis)
  await expect(offline.locations.pincode('600001')).resolves.toMatchObject({ locations: records })
  expect(offline.repository.postalLocations).toHaveBeenCalledTimes(1)
})
