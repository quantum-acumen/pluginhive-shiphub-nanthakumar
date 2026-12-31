import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPostgresPool, initializePostgres } from '../../db/postgres.js'
import { importIndiaLocations } from '../../db/indiaLocationImport.js'
import { createLocationRepository } from '../../repositories/locationRepository.js'
import { createLocationService } from '../../services/locations.js'

const run = process.env.TEST_DATABASE_URL ? test : test.skip

run('imports the location catalogue transactionally without duplicating locations or changing IDs', async () => {
  const schema = `shiphub_locations_${randomUUID().replaceAll('-', '')}`
  const directory = await mkdtemp(join(tmpdir(), 'shiphub-location-test-'))
  const file = join(directory, 'catalogue.json')
  const root = createPostgresPool(process.env.TEST_DATABASE_URL)
  const address = new URL(process.env.TEST_DATABASE_URL)
  address.searchParams.set('options', `${address.searchParams.get('options') ?? ''} -c search_path=${schema}`.trim())
  const pool = createPostgresPool(address.href)
  const dataset = { source: 'Test postal records', states: ['Tamil Nadu', 'Kerala'],
    cities: [['Tamil Nadu', 'Chennai'], ['Kerala', 'Kochi'], ['Kerala', 'Vypin']],
    offices: [['600001', 'Tamil Nadu', 'Chennai', 'Chennai GPO'], ['600001', 'Tamil Nadu', 'Chennai', 'Chennai GPO'],
      ['600001', 'Tamil Nadu', null, 'Other Office'], ['682001', 'Kerala', null, 'Kochi Office']],
    settlements: [['682001', 'Kerala', 'Kochi'], ['682001', 'Kerala', 'Vypin']],
  }
  try {
    await root.query(`CREATE SCHEMA ${schema}`)
    await initializePostgres(pool)
    await writeFile(file, JSON.stringify(dataset))
    await expect(importIndiaLocations(pool, file)).resolves.toBe(true)
    await expect(importIndiaLocations(pool, file)).resolves.toBe(false)
    await expect(importIndiaLocations(pool, undefined, { preserveCustom: true })).resolves.toBe(false)
    const repo = createLocationRepository(pool)
    const states = await repo.states()
    const tamilNadu = states.find(({ name }) => name === 'Tamil Nadu')
    expect((await repo.cities(tamilNadu.id, 'chen')).cities).toEqual([{ name: 'Chennai', id: expect.any(Number) }])
    expect(await repo.cities(tamilNadu.id, 'koch')).toEqual({ cities: [], hasMore: false })
    const locations = createLocationService(repo)
    expect(await locations.pincode('600001')).toMatchObject({ locations: [
      { city: 'Chennai', locality: 'Chennai GPO' }, { city: null, locality: 'Other Office' },
    ] })
    expect(await locations.pincode('682001')).toMatchObject({ locations: [
      { city: 'Kochi', locality: null }, { city: 'Vypin', locality: null }, { city: null, locality: 'Kochi Office' },
    ] })
    const senderAddress = { countryCode: 'IN', postalCode: '682001', region: 'Kerala', city: 'Kochi' }
    await expect(locations.validateShipment({ senderAddress })).resolves.toBeUndefined()
    await expect(locations.validateShipment({ senderAddress: { ...senderAddress, locality: 'Invented Office' } }))
      .rejects.toMatchObject({ code: 'PINCODE_MISMATCH' })

    await writeFile(file, JSON.stringify({ ...dataset, offices: [...dataset.offices, ['600001', 'Tamil Nadu', 'Kochi', 'Wrong State']] }))
    await expect(importIndiaLocations(pool, file)).rejects.toThrow('Invalid PIN or location reference')
    await writeFile(file, JSON.stringify({ ...dataset, settlements: [['600001', 'Kerala', 'Kochi']] }))
    await expect(importIndiaLocations(pool, file)).rejects.toThrow('Invalid PIN or location reference in settlement')
    expect(await repo.postalLocations('682001')).toHaveLength(3)
    await writeFile(file, JSON.stringify({ source: dataset.source, states: dataset.states, cities: dataset.cities.slice(0, 1),
      offices: dataset.offices.slice(0, 1) }))
    await expect(importIndiaLocations(pool, file)).resolves.toBe(true)
    expect(await repo.states()).toEqual(states)
    expect(await repo.postalLocations('600001')).toHaveLength(1)
    expect(await repo.postalLocations('682001')).toEqual([])
  } finally {
    await pool.end()
    try { await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`) }
    finally { await Promise.all([root.end(), rm(directory, { recursive: true, force: true })]) }
  }
})
