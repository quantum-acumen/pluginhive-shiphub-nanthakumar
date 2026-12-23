import { randomUUID } from 'node:crypto'
import { createPostgresPool, initializePostgres } from '../../db/postgres.js'
import { migrateCarrierRateCatalog } from '../../db/migrations/carrierRateCatalog.js'
import { createCarrierRateCatalogRepository } from '../../repositories/carrierRateCatalogRepository.js'
import { createCarrierBaseRateService } from '../../services/carrierBaseRateService.js'
import { calculateCarrierBaseRate } from '../../services/carrierRatePricing.js'
import profiles from '../../db/migrations/legacy-carrier-rate-cards.json' with { type: 'json' }

const run = process.env.TEST_DATABASE_URL ? test : test.skip

run.each(['uuid', 'bigint'])('catalog migration preserves revisions, history, and legacy prices with %s service IDs', async (idType) => {
  const databaseUrl = new URL(process.env.TEST_DATABASE_URL)
  const schema = `catalog_test_${randomUUID().replaceAll('-', '')}`
  const setup = createPostgresPool(databaseUrl.href)
  databaseUrl.searchParams.set('options', `-c search_path=${schema}`)
  const pool = createPostgresPool(databaseUrl.href)
  try {
    await setup.query(`CREATE SCHEMA ${schema}`)
    if (idType === 'bigint') await pool.query(`
      CREATE TABLE carriers (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        carrier_code VARCHAR(30) NOT NULL UNIQUE,
        name VARCHAR(120) NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE carrier_services (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        carrier_id BIGINT NOT NULL REFERENCES carriers(id) ON DELETE CASCADE,
        code VARCHAR(40) NOT NULL, name VARCHAR(120) NOT NULL,
        max_weight_kg NUMERIC NOT NULL CHECK (max_weight_kg > 0),
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE (carrier_id, code)
      );
      INSERT INTO carriers (carrier_code, name) VALUES ('SWIFTSHIP', 'SwiftShip');
      INSERT INTO carrier_services (carrier_id, code, name, max_weight_kg) VALUES (1, 'EXPRESS', 'Express', 25);
    `)
    await initializePostgres(pool)
    const date = new Date('2026-01-01T00:00:00Z')
    const id = randomUUID()
    const rate = {
      id, serviceName: 'Regional', zone: 'Test', currency: 'USD', pricingType: 'slab',
      slabs: [{ fromKg: 0, toKg: 5, price: 10 }], minimumWeightKg: 0, maximumWeightKg: 20,
      volumetricDivisor: 5000, roundingIncrementKg: 0.5,
      maximumDimensions: { lengthCm: 300, widthCm: 300, heightCm: 300 },
      deliveryDays: 2, effectiveStart: '2026-01-01', isActive: true, revision: 2,
      createdAt: date, updatedAt: date, createdBy: 'admin', updatedBy: 'admin',
    }
    await migrateCarrierRateCatalog(pool, async () => [{
      code: 'swiftship', configurations: [rate],
      configurationHistory: [{ configurationId: id, revision: 2, actor: 'admin', changedAt: date, after: rate }],
    }])
    await migrateCarrierRateCatalog(pool, () => { throw new Error('Migration reloaded MongoDB after completion.') })
    const catalog = createCarrierRateCatalogRepository(pool)
    const records = await catalog.getForCodes(profiles.map(({ code }) => code))
    expect(records.get('swiftship').find((entry) => entry.id === id)).toMatchObject({
      revision: 2, serviceName: 'Regional', slabs: rate.slabs,
    })
    const { rows: [carrier] } = await pool.query("SELECT id, code FROM carriers WHERE code = 'swiftship'")
    expect(await catalog.history(carrier.id, id, 0, 10)).toEqual([
      expect.objectContaining({ revision: 2, actor: 'admin', after: expect.objectContaining({ id, slabs: rate.slabs }) }),
    ])
    let comparisons = 0
    for (const profile of profiles) {
      const [imported] = records.get(profile.code).filter(({ legacyVolumetricFactor }) => legacyVolumetricFactor != null)
      for (const weightKg of [0.5, 2, 24, 26, 71]) for (const destination of ['Austin', 'Albany', 'Dallas']) for (const size of [10, 80]) {
        const dimensions = { lengthCm: size, widthCm: size, heightCm: size }
        const volumetricWeightKg = (size ** 3) / 5000
        const chargeable = Math.max(weightKg, volumetricWeightKg)
        const multiplier = { Austin: 0.85, Albany: 1, Dallas: 1.2 }[destination]
        const before = chargeable > profile.maximumWeightKg ? undefined : Number(((profile.basePrice +
          chargeable * profile.pricePerKg + volumetricWeightKg * profile.volumetricFactor) * multiplier).toFixed(2))
        const after = calculateCarrierBaseRate({ ...imported, isActive: true }, { origin: 'Austin', destination, weightKg, dimensions }, '2026-01-01').price
        expect(after).toBe(before)
        comparisons += 1
      }
    }
    expect(comparisons).toBe(120)
    const adminRates = createCarrierBaseRateService({
      repository: catalog,
      referenceService: { getCarrier: async () => carrier },
    })
    const services = await adminRates.listServices(carrier.id)
    const express = services.find(({ name }) => name === 'Express')
    expect(records.get('swiftship').find(({ legacyVolumetricFactor }) => legacyVolumetricFactor != null).serviceId)
      .toBe(express.id)
    if (idType === 'bigint') expect(express).toMatchObject({ id: '1', code: 'EXPRESS' })
    expect(await adminRates.saveService(carrier.id, { isActive: false }, express.id))
      .toMatchObject({ id: express.id, code: express.code, isActive: false })
    const created = await adminRates.saveService(carrier.id, { code: 'priority', name: 'Priority' })
    expect(created.id).toMatch(idType === 'bigint' ? /^[0-9]+$/ : /^[0-9a-f-]{36}$/)
  } finally {
    await pool.end()
    try { await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`) } finally { await setup.end() }
  }
})
