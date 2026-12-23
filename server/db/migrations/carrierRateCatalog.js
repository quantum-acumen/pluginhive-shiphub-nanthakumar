import { randomUUID } from 'node:crypto'
import { createReferenceRepository } from '../../repositories/referenceRepository.js'
import { writeCarrierService, writeRateConfiguration, writeRateHistory } from '../../repositories/carrierRateCatalogRepository.js'
import defaults from './legacy-carrier-rate-cards.json' with { type: 'json' }

const migration = 'carrier-rate-catalog-v1'
const importedAt = new Date('1970-01-01T00:00:00.000Z')

export function legacyRateConfiguration(profile, id, isActive = true) {
  return {
    id, shipmentType: 'DOMESTIC', zone: 'Legacy default', currency: profile.currency, pricingType: 'linear',
    basePrice: profile.basePrice, pricePerKg: profile.pricePerKg, minimumWeightKg: 0, maximumWeightKg: profile.maximumWeightKg,
    volumetricDivisor: 5000, roundingIncrementKg: null, maximumDimensions: { lengthCm: 300, widthCm: 300, heightCm: 300 },
    origins: [], destinations: [], originCountries: [], destinationCountries: [], productCategories: [],
    deliveryDays: profile.deliveryDays, effectiveStart: '1970-01-01', effectiveEnd: null, isActive, revision: 1, slabs: [],
    createdBy: 'migration', updatedBy: 'migration', createdAt: importedAt, updatedAt: importedAt,
    legacyVolumetricFactor: profile.volumetricFactor,
    legacySameLocationMultiplier: 0.85, legacySameInitialMultiplier: 1, legacyOtherRouteMultiplier: 1.2,
  }
}

async function importCarrier(db, source, profile) {
  const refs = createReferenceRepository(db)
  let { rows: [carrier] } = await db.query('SELECT id FROM carriers WHERE code = $1', [source.code])
  if (!carrier && profile) carrier = await refs.createCarrier({
    code: profile.code, name: profile.name, contactEmail: null, phone: null, trackingUrlTemplate: null,
  })
  if (!carrier) throw new Error('Legacy rate card has no matching carrier: ' + source.code)

  const services = new Map()
  for (const name of new Set([profile?.serviceName, ...(source.configurations ?? []).map((rate) => rate.serviceName)].filter(Boolean))) {
    const key = name.trim().toLowerCase()
    if (services.has(key)) continue
    const slug = key.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    const { rows } = await db.query(`
      SELECT id::text AS id, code, lower(btrim(name)) AS normalized_name FROM carrier_services
      WHERE carrier_id = $1 AND (lower(btrim(name)) = $2 OR lower(code) = $3)
    `, [carrier.id, key, slug])
    const existing = rows.find(({ normalized_name }) => normalized_name === key)
    const code = !slug || rows.some((row) => row.code.toLowerCase() === slug) ? randomUUID() : slug
    const service = existing ?? await writeCarrierService(db, carrier.id, { code, name, isActive: true })
    services.set(key, service.id)
  }

  const configs = source.configurations ?? []
  for (const rate of configs) {
    await writeRateConfiguration(db, {
      ...rate, serviceId: services.get(rate.serviceName.trim().toLowerCase()), shipmentType: rate.shipmentType ?? 'DOMESTIC',
      origins: rate.origins ?? [], destinations: rate.destinations ?? [], originCountries: rate.originCountries ?? [],
      destinationCountries: rate.destinationCountries ?? [], productCategories: rate.productCategories ?? [], slabs: rate.slabs ?? [],
    }, true)
  }
  for (const entry of source.configurationHistory ?? []) await writeRateHistory(db, entry.configurationId, entry, true)
  if (profile) {
    const rate = legacyRateConfiguration(profile, randomUUID(),
      !configs.some(({ shipmentType }) => (shipmentType ?? 'DOMESTIC') === 'DOMESTIC'))
    rate.serviceId = services.get(profile.serviceName.toLowerCase())
    await writeRateConfiguration(db, rate, true)
  }
}

// The marker, catalog rows and history commit together. A resumed migration reads no Mongo data after commit.
export async function migrateCarrierRateCatalog(pool, loadMongoCards) {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    await db.query('SELECT pg_advisory_xact_lock(404042)')
    await db.query(`CREATE TABLE IF NOT EXISTS shiphub_deploy_migrations (
      release_sha text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`)
    const { rowCount } = await db.query('SELECT 1 FROM shiphub_deploy_migrations WHERE release_sha = $1', [migration])
    if (!rowCount) {
      const cards = new Map((await loadMongoCards()).map((card) => [card.code, card]))
      for (const profile of defaults) {
        await importCarrier(db, cards.get(profile.code) ?? profile, profile)
        cards.delete(profile.code)
      }
      for (const card of cards.values()) await importCarrier(db, card)
      await db.query('INSERT INTO shiphub_deploy_migrations (release_sha) VALUES ($1)', [migration])
    }
    await db.query('COMMIT')
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  } finally {
    db.release()
  }
}
