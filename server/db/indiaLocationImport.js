import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import { locationNameKey } from '../services/locations.js'
import { isIndiaPin } from '../services/shipmentDetails.js'

const bundled = new URL('./data/india-locations.json.gz', import.meta.url)
const previousBundledDigest = 'f85b4d9b108308b0e493b3828159ce15411c106178947ebe2a8b7103746f2963'

function name(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 120 || [...value].some((char) => char < ' ' || char === '\u007f')) {
    throw new Error('Invalid name in the India location catalogue.')
  }
  return value.trim()
}

export async function importIndiaLocations(pool, input = bundled, { preserveCustom = false } = {}) {
  const client = await pool.connect()
  try {
    const mayReplace = (digest) => !digest || (input === bundled && digest === previousBundledDigest)
    const current = () => client.query('SELECT digest FROM location_catalog WHERE id = 1')
    if (preserveCustom && !mayReplace((await current()).rows[0]?.digest)) return false
    const bytes = await readFile(input)
    const digest = createHash('sha256').update(bytes).digest('hex')
    const decoded = bytes[0] === 31 && bytes[1] === 139 ? gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }) : bytes
    const { source, states, cities, offices, settlements = [] } = JSON.parse(decoded)
    if (typeof source !== 'string' || !source.trim() || !Array.isArray(states) || !states.length ||
        !Array.isArray(cities) || !Array.isArray(offices) || !offices.length || !Array.isArray(settlements)) {
      throw new Error('The catalogue must contain a source, states, cities and post offices.')
    }
    const stateRows = new Map(states.map((state) => [locationNameKey(name(state)), name(state)]))
    const cityRows = new Map()
    for (const [state, city] of cities) {
      const stateKey = locationNameKey(name(state))
      const cityKey = locationNameKey(name(city))
      if (!stateRows.has(stateKey)) throw new Error(`City references an unknown state: ${state}.`)
      cityRows.set(`${stateKey}\0${cityKey}`, { state_key: stateKey, name_key: cityKey, name: name(city) })
    }
    await client.query('BEGIN')
    try {
      await client.query('SELECT pg_advisory_xact_lock(404042)')
      const existing = await current()
      const storedDigest = existing.rows[0]?.digest
      if ((preserveCustom && !mayReplace(storedDigest)) || storedDigest === digest) {
        await client.query('COMMIT')
        return false
      }
      await client.query(`
        INSERT INTO location_states (name_key, name)
        SELECT name_key, name FROM jsonb_to_recordset($1) AS row(name_key text, name text)
        ON CONFLICT (name_key) DO UPDATE SET name = EXCLUDED.name
      `, [JSON.stringify([...stateRows].map(([name_key, name]) => ({ name_key, name })))])
      const cityJson = JSON.stringify([...cityRows.values()])
      await client.query(`
        INSERT INTO location_cities (state_id, name_key, name)
        SELECT s.id, row.name_key, row.name FROM jsonb_to_recordset($1) AS row(state_key text, name_key text, name text)
        JOIN location_states s ON s.name_key = row.state_key
        ON CONFLICT (state_id, name_key) DO UPDATE SET name = EXCLUDED.name
      `, [cityJson])
      if (existing.rowCount) {
        await client.query('DELETE FROM location_post_offices')
        await client.query('DELETE FROM location_pin_settlements')
      }
      const postalStates = new Set()
      for (let offset = 0; offset < offices.length; offset += 5000) {
        const rows = offices.slice(offset, offset + 5000).map(([pincode, state, city, locality]) => {
          const state_key = locationNameKey(name(state))
          const city_key = city == null ? null : locationNameKey(name(city))
          if (!isIndiaPin(pincode) || !stateRows.has(state_key) || (city_key && !cityRows.has(`${state_key}\0${city_key}`))) {
            throw new Error(`Invalid PIN or location reference in post office row for ${pincode}.`)
          }
          if (settlements.length) postalStates.add(`${pincode}\0${state_key}`)
          return { pincode, state_key, city_key, locality: name(locality), locality_key: locationNameKey(name(locality)) }
        })
        await client.query(`
          INSERT INTO location_post_offices (pincode, state_id, city_id, locality, locality_key)
          SELECT row.pincode, s.id, c.id, row.locality, row.locality_key
          FROM jsonb_to_recordset($1) AS row(pincode text, state_key text, city_key text, locality text, locality_key text)
          JOIN location_states s ON s.name_key = row.state_key
          LEFT JOIN location_cities c ON c.state_id = s.id AND c.name_key = row.city_key
          ON CONFLICT DO NOTHING
        `, [JSON.stringify(rows)])
      }
      for (let offset = 0; offset < settlements.length; offset += 5000) {
        const rows = settlements.slice(offset, offset + 5000).map(([pincode, state, city]) => {
          const state_key = locationNameKey(name(state))
          const city_key = locationNameKey(name(city))
          if (!postalStates.has(`${pincode}\0${state_key}`) || !cityRows.has(`${state_key}\0${city_key}`)) {
            throw new Error(`Invalid PIN or location reference in settlement row for ${pincode}.`)
          }
          return { pincode, state_key, city_key }
        })
        await client.query(`
          INSERT INTO location_pin_settlements (pincode, state_id, city_id)
          SELECT row.pincode, s.id, c.id
          FROM jsonb_to_recordset($1) AS row(pincode text, state_key text, city_key text)
          JOIN location_states s ON s.name_key = row.state_key
          JOIN location_cities c ON c.state_id = s.id AND c.name_key = row.city_key
          ON CONFLICT DO NOTHING
        `, [JSON.stringify(rows)])
      }
      if (existing.rowCount) {
        await client.query(`
          WITH keep_cities AS MATERIALIZED (
            SELECT s.id AS state_id, row.name_key FROM jsonb_to_recordset($1) AS row(state_key text, name_key text)
            JOIN location_states s ON s.name_key = row.state_key
          )
          DELETE FROM location_cities c WHERE NOT EXISTS (
            SELECT 1 FROM keep_cities k WHERE k.state_id = c.state_id AND k.name_key = c.name_key
          )
        `, [cityJson])
        await client.query('DELETE FROM location_states WHERE NOT (name_key = ANY($1::text[]))', [[...stateRows.keys()]])
      }
      await client.query(`
        INSERT INTO location_catalog (id, digest, source) VALUES (1, $1, $2)
        ON CONFLICT (id) DO UPDATE SET digest = EXCLUDED.digest, source = EXCLUDED.source, imported_at = now()
      `, [digest, source.trim()])
      await client.query('COMMIT')
      return true
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
  } finally {
    client.release()
  }
}
