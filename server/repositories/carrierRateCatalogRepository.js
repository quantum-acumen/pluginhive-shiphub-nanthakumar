const rateColumns = {
  id: 'id', serviceId: 'service_id', shipmentType: 'shipment_type', zone: 'zone', currency: 'currency',
  pricingType: 'pricing_type', basePrice: 'base_price', pricePerKg: 'price_per_kg', surcharge: 'surcharge',
  customsProcessingFee: 'customs_processing_fee', estimatedDutiesAndTaxes: 'estimated_duties_and_taxes',
  minimumWeightKg: 'minimum_weight_kg', maximumWeightKg: 'maximum_weight_kg', volumetricDivisor: 'volumetric_divisor',
  roundingIncrementKg: 'rounding_increment_kg', origins: 'origins', destinations: 'destinations',
  originCountries: 'origin_countries', destinationCountries: 'destination_countries', productCategories: 'product_categories',
  deliveryDays: 'delivery_days', effectiveStart: 'effective_start', effectiveEnd: 'effective_end',
  isActive: 'is_active', revision: 'revision', createdBy: 'created_by', updatedBy: 'updated_by',
  createdAt: 'created_at', updatedAt: 'updated_at', legacyVolumetricFactor: 'legacy_volumetric_factor',
  legacySameLocationMultiplier: 'legacy_same_location_multiplier', legacySameInitialMultiplier: 'legacy_same_initial_multiplier',
  legacyOtherRouteMultiplier: 'legacy_other_route_multiplier',
}
const columns = [...Object.values(rateColumns), 'maximum_length_cm', 'maximum_width_cm', 'maximum_height_cm']
const serviceFields = 's.id, s.code, s.name, s.is_active AS "isActive"'

function configuration({ rate, serviceId, serviceName, serviceActive, slabs }) {
  const data = Object.fromEntries(Object.entries(rateColumns).map(([key, column]) => [key, rate[column]]))
  return { ...data, serviceId, serviceName, serviceActive, slabs,
    maximumDimensions: { lengthCm: rate.maximum_length_cm, widthCm: rate.maximum_width_cm, heightCm: rate.maximum_height_cm } }
}

export function createCarrierRateCatalogRepository(pool) {
  async function readRates(db, codes) {
    const { rows } = await db.query(`
      SELECT c.code, to_jsonb(r) AS rate, s.id::text AS "serviceId", s.name AS "serviceName", s.is_active AS "serviceActive",
        COALESCE((SELECT jsonb_agg(jsonb_build_object('fromKg', w.from_kg, 'toKg', w.to_kg, 'price', w.price)
          ORDER BY w.from_kg) FROM carrier_rate_slabs w WHERE w.rate_configuration_id = r.id), '[]') AS slabs
      FROM carrier_rate_configurations r JOIN carrier_services s ON s.id = r.service_id
      JOIN carriers c ON c.id = s.carrier_id
      WHERE c.code = ANY($1::text[]) ORDER BY r.created_at, r.id
    `, [codes])
    return rows
  }

  async function listServices(db, carrierId) {
    const { rows } = await db.query(`
      SELECT ${serviceFields} FROM carrier_services s WHERE s.carrier_id = $1 ORDER BY lower(s.name), s.id
    `, [carrierId])
    return rows
  }

  return {
    listServices: (id) => listServices(pool, id),
    async getForCodes(codes) {
      const records = new Map(codes.map((code) => [code, []]))
      for (const row of await readRates(pool, codes)) records.get(row.code).push(configuration(row))
      return records
    },
    async history(carrierId, rateId, offset, limit) {
      const owner = await pool.query(`
        SELECT 1 FROM carrier_rate_configurations r JOIN carrier_services s ON s.id = r.service_id
        WHERE r.id = $1 AND s.carrier_id = $2
      `, [rateId, carrierId])
      if (!owner.rowCount) return null
      const { rows } = await pool.query(`
        SELECT revision, actor, changed_at AS "changedAt", after FROM carrier_rate_history
        WHERE rate_configuration_id = $1 ORDER BY revision DESC OFFSET $2 LIMIT $3
      `, [rateId, offset, limit])
      return rows
    },
    async withCarrier(carrier, operation) {
      const db = await pool.connect()
      try {
        await db.query('BEGIN')
        const locked = await db.query('SELECT 1 FROM carriers WHERE id = $1 AND code = $2 FOR UPDATE', [carrier.id, carrier.code])
        if (!locked.rowCount) {
          await db.query('ROLLBACK')
          return null
        }
        const result = await operation({
          listServices: () => listServices(db, carrier.id),
          async listRates() { return (await readRates(db, [carrier.code])).map(configuration) },
          saveService: (service, existing) => writeCarrierService(db, carrier.id, service, existing),
          async saveRate(rate, history) {
            await writeRateConfiguration(db, rate)
            await writeRateHistory(db, rate.id, history)
          },
        })
        await db.query('COMMIT')
        return result
      } catch (error) {
        await db.query('ROLLBACK')
        throw error
      } finally {
        db.release()
      }
    },
  }
}

// Catalog edits and imports call these inside their transaction.
export async function writeCarrierService(db, carrierId, { id, code, name, isActive }, existing = false) {
  const fields = 'id::text AS id, code, name, is_active AS "isActive"'
  const values = [carrierId, code, name, isActive]
  const { rows: [service] } = existing
    ? await db.query(`
      UPDATE carrier_services SET code = $2, name = $3, is_active = $4, updated_at = NOW()
      WHERE carrier_id = $1 AND id = $5 RETURNING ${fields}
    `, [...values, id])
    : await db.query(`
      INSERT INTO carrier_services (carrier_id, code, name, is_active)
      VALUES ($1, $2, $3, $4) RETURNING ${fields}
    `, values)
  return service
}

export async function writeRateConfiguration(db, rate, importing = false) {
  const data = Object.fromEntries(Object.entries(rateColumns).map(([key, column]) => [column, rate[key] ?? null]))
  Object.assign(data, {
    maximum_length_cm: rate.maximumDimensions.lengthCm,
    maximum_width_cm: rate.maximumDimensions.widthCm,
    maximum_height_cm: rate.maximumDimensions.heightCm,
  })
  const { rowCount } = await db.query(`
    INSERT INTO carrier_rate_configurations (${columns.join(', ')})
    SELECT ${columns.join(', ')} FROM jsonb_populate_record(NULL::carrier_rate_configurations, $1::jsonb)
    ON CONFLICT (id) ${importing ? 'DO NOTHING' : `DO UPDATE SET ${columns.slice(1).map((col) => `${col} = EXCLUDED.${col}`).join(', ')}`}
  `, [data])
  if (!rowCount) return
  await db.query('DELETE FROM carrier_rate_slabs WHERE rate_configuration_id = $1', [rate.id])
  if (rate.slabs.length) await db.query(`
    INSERT INTO carrier_rate_slabs (rate_configuration_id, from_kg, to_kg, price)
    SELECT $1, "fromKg", "toKg", price FROM jsonb_to_recordset($2::jsonb)
      AS slab("fromKg" numeric, "toKg" numeric, price numeric)
  `, [rate.id, JSON.stringify(rate.slabs)])
}

export function writeRateHistory(db, id, { revision, actor, changedAt, after }, importing = false) {
  return db.query(`
    INSERT INTO carrier_rate_history (rate_configuration_id, revision, actor, changed_at, after)
    VALUES ($1, $2, $3, $4, $5) ${importing ? 'ON CONFLICT DO NOTHING' : ''}
  `, [id, revision, actor, changedAt, after])
}
