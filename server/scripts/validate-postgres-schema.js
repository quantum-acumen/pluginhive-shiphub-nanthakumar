import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const { Client } = pg
const schemaPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../db/postgres-schema.sql')
const connectionString = process.env.DATABASE_URL
if (!connectionString) throw new Error('DATABASE_URL must point to an isolated validation database.')

const client = new Client({ connectionString })
const schema = await readFile(schemaPath, 'utf8')
const tables = ['carriers', 'sellers', 'seller_carriers', 'carrier_services',
  'carrier_rate_configurations', 'carrier_rate_slabs', 'carrier_rate_history']

function schemaTables() {
  return client.query(`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
  `, [tables])
}

async function expectConstraint(sql, code) {
  await client.query('SAVEPOINT invalid_rate_catalog_write')
  try {
    await assert.rejects(client.query(sql), { code })
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT invalid_rate_catalog_write')
    await client.query('RELEASE SAVEPOINT invalid_rate_catalog_write')
  }
}

async function validateRateCatalog(carrierIdType, serviceIdType = 'uuid') {
  await client.query(`
    INSERT INTO carrier_services (carrier_id, code, name)
      SELECT id, 'express', 'Express'
      FROM carriers WHERE code = 'swiftship';
    INSERT INTO carrier_services (carrier_id, code, name)
      SELECT id, 'ground', 'Ground'
      FROM carriers WHERE code = 'swiftship';
    INSERT INTO carrier_rate_configurations (
      id, service_id, shipment_type, zone, currency, pricing_type, base_price, price_per_kg,
      minimum_weight_kg, maximum_weight_kg, volumetric_divisor, rounding_increment_kg,
      maximum_length_cm, maximum_width_cm, maximum_height_cm, delivery_days, effective_start,
      is_active, revision, created_by, updated_by, legacy_volumetric_factor,
      legacy_same_location_multiplier, legacy_same_initial_multiplier, legacy_other_route_multiplier
    ) VALUES
      ('20000000-0000-4000-8000-000000000001', (SELECT id FROM carrier_services WHERE code = 'express'),
       'DOMESTIC', 'Default', 'USD', 'linear', 12.50, 2.40,
       0, 70, 5000, NULL, 300, 300, 300, 1, '2026-01-01', TRUE, 1, 'import', 'import', 0.08, 0.85, 1, 1.2),
      ('20000000-0000-4000-8000-000000000002', (SELECT id FROM carrier_services WHERE code = 'ground'),
       'DOMESTIC', 'Default', 'USD', 'slab', NULL, NULL,
       0, 25, 5000, 0.5, 300, 300, 300, 4, '2026-01-01', TRUE, 2, 'admin', 'admin', NULL, NULL, NULL, NULL);
    INSERT INTO carrier_rate_slabs (rate_configuration_id, from_kg, to_kg, price)
      VALUES ('20000000-0000-4000-8000-000000000002', 0, 5, 19.95);
    INSERT INTO carrier_rate_history (rate_configuration_id, revision, actor, changed_at, after)
      VALUES ('20000000-0000-4000-8000-000000000002', 2, 'admin', '2026-01-01T00:00:00Z',
              '{"serviceName":"Ground","slabs":[{"fromKg":0,"toKg":5,"price":19.95}]}');
  `)
  await client.query(schema)
  const { rows } = await client.query(`
    SELECT pg_typeof(s.carrier_id)::text AS carrier_id_type, pg_typeof(r.service_id)::text AS service_id_type,
           c.code AS carrier, s.code AS service,
           r.revision, r.legacy_other_route_multiplier::text AS legacy_multiplier,
           w.price::text AS slab_price, h.after->>'serviceName' AS history_service
    FROM carrier_services s
      JOIN carriers c ON c.id = s.carrier_id
      JOIN carrier_rate_configurations r ON r.service_id = s.id
      LEFT JOIN carrier_rate_slabs w ON w.rate_configuration_id = r.id
      LEFT JOIN carrier_rate_history h ON h.rate_configuration_id = r.id AND h.revision = r.revision
    ORDER BY s.code
  `)
  assert.deepEqual(rows, [
    { carrier_id_type: carrierIdType, service_id_type: serviceIdType, carrier: 'swiftship', service: 'express', revision: 1,
      legacy_multiplier: '1.2000', slab_price: null, history_service: null },
    { carrier_id_type: carrierIdType, service_id_type: serviceIdType, carrier: 'swiftship', service: 'ground', revision: 2,
      legacy_multiplier: null, slab_price: '19.9500', history_service: 'Ground' },
  ])
  await expectConstraint(`
    INSERT INTO carrier_services (carrier_id, code, name)
      SELECT id, 'duplicate', ' express '
      FROM carriers WHERE code = 'swiftship'
  `, '23505')
  await expectConstraint(`
    DELETE FROM carrier_services WHERE code = 'express'
  `, '23503')
  await expectConstraint('UPDATE carrier_rate_configurations SET base_price = NULL WHERE pricing_type = \'linear\'', '23514')
  await expectConstraint('UPDATE carrier_rate_configurations SET legacy_other_route_multiplier = NULL WHERE pricing_type = \'linear\'', '23514')
  await expectConstraint('UPDATE carrier_rate_slabs SET to_kg = from_kg', '23514')
  await expectConstraint("UPDATE carrier_rate_history SET after = '[]'", '23514')
}

try {
  await client.connect()

  // PostgreSQL DDL is transactional here, so CI can verify rollback behavior
  // without leaving test tables behind before the repeatability check.
  await client.query('BEGIN')
  await client.query(schema)
  assert.equal((await schemaTables()).rowCount, tables.length, 'Schema did not create all reference and rate catalog tables.')
  await client.query('ROLLBACK')

  assert.equal((await schemaTables()).rowCount, 0, 'Schema rollback left reference or rate catalog tables behind.')

  await client.query(schema)
  await client.query(schema)
  const carrierType = await client.query(`
    SELECT data_type FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'carriers' AND column_name = 'id'
  `)
  const sellerCarrierType = await client.query(`
    SELECT data_type FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'sellers' AND column_name = 'carrier_id'
  `)
  if (carrierType.rows[0]?.data_type !== 'uuid' || sellerCarrierType.rows[0]?.data_type !== 'uuid') {
    throw new Error('Seller carrier reference must use the carriers UUID type.')
  }
  const capability = { shipmentTypes: ['DOMESTIC'], originCountries: ['US'] }
  await client.query("UPDATE carriers SET shipping_capabilities = $1 WHERE code = 'swiftship'", [capability])
  await client.query(schema)
  const { rows: [carrier] } = await client.query("SELECT shipping_capabilities FROM carriers WHERE code = 'swiftship'")
  if (JSON.stringify(carrier?.shipping_capabilities?.shipmentTypes) !== JSON.stringify(capability.shipmentTypes) ||
      carrier?.shipping_capabilities?.originCountries?.[0] !== 'US') {
    throw new Error('Repeating the migration changed carrier shipping capabilities.')
  }
  await client.query('BEGIN')
  try {
    await validateRateCatalog('uuid')
  } finally {
    await client.query('ROLLBACK')
  }
  console.log('Rate catalog: fresh schema, rollback, repeatability, and constraints passed.')
  await client.query('BEGIN')
  try {
    // Exercise a pre-existing installation with generated numeric seller IDs.
    await client.query('CREATE SCHEMA legacy_carrier_validation')
    await client.query('SET LOCAL search_path TO legacy_carrier_validation')
    await client.query(`
      CREATE TABLE carriers (
        id UUID PRIMARY KEY, name VARCHAR(120) NOT NULL UNIQUE,
        contact_email VARCHAR(254), phone VARCHAR(40),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE sellers (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        name VARCHAR(120) NOT NULL, email VARCHAR(254) NOT NULL UNIQUE,
        address TEXT, carrier_id UUID REFERENCES carriers(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO carriers (id, name) VALUES ('68899310-04cb-40a1-820b-b09ecfad39d8', 'SwiftShip');
      INSERT INTO sellers (name, email, carrier_id)
        VALUES ('Legacy Seller', 'legacy@example.test', '68899310-04cb-40a1-820b-b09ecfad39d8');
    `)
    await client.query(schema)
    const { rows: [assignment] } = await client.query(`
      SELECT pg_typeof(sc.seller_id)::text AS type, c.code, sc.is_active
      FROM seller_carriers sc JOIN carriers c ON c.id = sc.carrier_id
    `)
    if (assignment?.type !== 'bigint' || assignment.code !== 'swiftship' || !assignment.is_active) {
      throw new Error('Legacy carrier backfill did not preserve linked numeric seller IDs.')
    }
    await client.query('UPDATE seller_carriers SET is_active = FALSE')
    await client.query(schema)
    const { rowCount } = await client.query('SELECT 1 FROM seller_carriers WHERE is_active')
    if (rowCount !== 0) throw new Error('Repeating the migration reactivated a revoked assignment.')
    const { rows: [categories] } = await client.query('SELECT business_categories, other_business_category FROM sellers WHERE id = 1')
    if (categories?.business_categories.length !== 0 || categories.other_business_category !== null) {
      throw new Error('Existing sellers must start with empty business categories.')
    }
    await client.query("UPDATE sellers SET business_categories = ARRAY['Electronics', 'Other'], other_business_category = 'Instruments' WHERE id = 1")
    await client.query(schema)
    const { rows: [savedCategories] } = await client.query('SELECT business_categories, other_business_category FROM sellers WHERE id = 1')
    if (savedCategories.business_categories.join(',') !== 'Electronics,Other' || savedCategories.other_business_category !== 'Instruments') {
      throw new Error('Repeating the migration changed seller business categories.')
    }
  } finally {
    await client.query('ROLLBACK')
  }
  await client.query('BEGIN')
  try {
    // Reproduce the legacy schema with numeric carriers and an existing assignment table.
    await client.query('CREATE SCHEMA legacy_numeric_carrier_validation')
    await client.query('SET LOCAL search_path TO legacy_numeric_carrier_validation')
    await client.query(`
      CREATE TABLE carriers (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        carrier_code VARCHAR(30) NOT NULL UNIQUE, name VARCHAR(120) NOT NULL,
        tracking_url_template VARCHAR(500) NOT NULL, is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE sellers (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        seller_code VARCHAR(30) NOT NULL UNIQUE, name VARCHAR(120) NOT NULL,
        email VARCHAR(254) NOT NULL UNIQUE, address TEXT,
        carrier_id BIGINT REFERENCES carriers(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE seller_carriers (
        seller_id BIGINT NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
        carrier_id BIGINT NOT NULL REFERENCES carriers(id) ON DELETE CASCADE,
        account_reference VARCHAR(60) NOT NULL, account_number VARCHAR(60) NOT NULL,
        is_enabled BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (seller_id, carrier_id)
      );
      CREATE TABLE carrier_services (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        carrier_id BIGINT NOT NULL REFERENCES carriers(id) ON DELETE CASCADE,
        code VARCHAR(40) NOT NULL, name VARCHAR(120) NOT NULL,
        max_weight_kg NUMERIC NOT NULL CHECK (max_weight_kg > 0),
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (carrier_id, code)
      );
      INSERT INTO carriers (carrier_code, name, tracking_url_template)
        VALUES ('SWIFTSHIP', 'Swift Legacy', 'https://example.test/track/{id}'),
               ('OTHER', 'Other Carrier', 'https://example.test/track/{id}');
      INSERT INTO sellers (seller_code, name, email, carrier_id)
        VALUES ('SELLER1', 'Legacy Seller', 'legacy@example.test', 1),
               ('SELLER2', 'Preferred Carrier Seller', 'preferred@example.test', 2);
      INSERT INTO seller_carriers (seller_id, carrier_id, is_enabled, account_reference, account_number)
        VALUES (1, 1, FALSE, 'account-ref', 'account-number');
      INSERT INTO carrier_services (carrier_id, code, name, max_weight_kg)
        VALUES (1, 'LEGACY-EXPRESS', 'Legacy Express', 25);
    `)
    await client.query(schema)
    await client.query(schema)
    const { rows: [retainedMetadata] } = await client.query(`
      SELECT carrier_code, code, tracking_url_template FROM carriers WHERE name = 'Other Carrier'
    `)
    if (retainedMetadata.carrier_code !== 'OTHER' || retainedMetadata.code !== 'other' ||
        retainedMetadata.tracking_url_template !== 'https://example.test/track/{id}') {
      throw new Error('Carrier metadata backfill failed to preserve an existing tracking template.')
    }
    const { rows: [existing, backfilled] } = await client.query(`
      SELECT sc.seller_id::text, sc.carrier_id::text, sc.is_active,
             sc.account_reference, sc.account_number, c.code
      FROM seller_carriers sc JOIN carriers c ON sc.carrier_id = c.id
      ORDER BY sc.seller_id
    `)
    if (existing?.carrier_id !== '1' || existing.code !== 'swiftship' || existing.is_active ||
        existing.account_reference !== 'account-ref' || existing.account_number !== 'account-number' ||
        backfilled?.carrier_id !== '2' || !backfilled.is_active) {
      throw new Error('Migrating numeric carriers changed existing IDs, account details, or permissions.')
    }
    const { rows: seeded } = await client.query(`
      SELECT code FROM carriers WHERE code IN ('greenfreight', 'parcelpost', 'swiftship') ORDER BY code
    `)
    if (seeded.map(({ code }) => code).join(',') !== 'greenfreight,parcelpost,swiftship') {
      throw new Error('Missing or duplicate carrier integrations in the legacy numeric schema.')
    }
    await client.query(`
      INSERT INTO carriers (name, code, carrier_code, tracking_url_template, contact_email, phone)
        VALUES ('New carrier without account settings', 'example', 'EXAMPLE',
                'https://carrier.example/track/{trackingNumber}', 'carrier@example.test', '555-0100');
      INSERT INTO seller_carriers (seller_id, carrier_id, assigned_by)
        SELECT 1, id, 'test-admin' FROM carriers WHERE code = 'parcelpost';
    `)
    await validateRateCatalog('bigint', 'bigint')
    const { rows: [legacyService] } = await client.query(`
      SELECT id::text, code, max_weight_kg::text, updated_at IS NOT NULL AS has_updated_at
      FROM carrier_services WHERE code = 'LEGACY-EXPRESS'
    `)
    assert.deepEqual(legacyService, {
      id: '1', code: 'LEGACY-EXPRESS', max_weight_kg: '25', has_updated_at: true,
    })
  } finally {
    await client.query('ROLLBACK')
  }
  console.log('Rate catalog: legacy numeric carrier and service foreign keys passed.')
  console.log('PostgreSQL schema validation passed for fresh and legacy databases, including numeric carrier IDs and existing assignments.')
} finally {
  await client.end()
}
