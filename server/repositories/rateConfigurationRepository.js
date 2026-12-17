import { randomUUID } from 'node:crypto'
import { HttpError } from '../errors.js'

const columns = `r.id, r.carrier_id::text AS "carrierId", r.seller_id::text AS "sellerId",
  r.service, r.currency, r.markup_type AS "markupType", r.markup::float8,
  r.shipping_charge::float8 AS "shippingCharge", r.surcharge::float8,
  r.is_active AS "isActive", r.revision, r.updated_at AS "updatedAt"`

export function createRateConfigurationRepository(pool) {
  return {
    async list(carrierId, { sellerId, service, status, markupType, sort, page, pageSize }) {
      const filters = `FROM rate_configurations r
        WHERE r.carrier_id = $1 AND ($2::text IS NULL OR
          ($2 = 'default' AND r.seller_id IS NULL) OR r.seller_id::text = $2)
          AND ($3::text IS NULL OR strpos(r.service_key, lower($3)) > 0)
          AND ($4::boolean IS NULL OR r.is_active = $4)
          AND ($5::text IS NULL OR r.markup_type = $5)`
      const params = [carrierId, sellerId, service, status, markupType]
      const ordering = {
        service: 'r.service_key, r.seller_id NULLS FIRST, r.currency, r.id',
        newest: 'r.updated_at DESC, r.id',
        oldest: 'r.updated_at ASC, r.id',
      }[sort]
      const { rows: [result] } = await pool.query(`
        SELECT (SELECT count(*)::integer ${filters}) AS total,
          COALESCE((SELECT jsonb_agg(to_jsonb(items))
            FROM (SELECT ${columns} ${filters}
              ORDER BY ${ordering}
              LIMIT $6 OFFSET $7) items), '[]'::jsonb) AS data
      `, [...params, pageSize, (page - 1) * pageSize])
      return { data: result.data, pagination: { page, pageSize, totalPages: Math.ceil(result.total / pageSize), totalRecords: result.total } }
    },
    async history(carrierId, id, page, pageSize) {
      const { rows } = await pool.query(`
        SELECT h.revision, h.actor, h.before_change AS "before", h.after_change AS "after",
          h.changed_at AS "changedAt"
        FROM rate_configuration_history h JOIN rate_configurations r ON r.id = h.configuration_id
        WHERE r.carrier_id = $1 AND r.id = $2
        ORDER BY h.revision DESC LIMIT $3 OFFSET $4
      `, [carrierId, id, pageSize, (page - 1) * pageSize])
      return rows
    },
    async save(carrier, input, actor, id) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const { rows: [lockedCarrier] } = await client.query('SELECT code FROM carriers WHERE id = $1 FOR SHARE', [carrier.id])
        if (lockedCarrier?.code !== carrier.code) {
          throw new HttpError(409, 'CARRIER_CHANGED', 'The carrier changed. Reload and try again.')
        }
        let previous = null
        if (id) {
          const { rows } = await client.query(`
            SELECT ${columns} FROM rate_configurations r WHERE r.id = $1 AND r.carrier_id = $2 FOR UPDATE
          `, [id, carrier.id])
          previous = rows[0]
          if (!previous) throw new HttpError(404, 'NOT_FOUND', 'Rate configuration not found.')
          if (previous.revision !== input.revision) {
            throw new HttpError(409, 'RATE_CONFIGURATION_CHANGED', 'This configuration changed. Reload and try again.')
          }
        }
        if (input.sellerId && input.isActive) {
          const { rowCount } = await client.query(`
            SELECT 1 FROM seller_carriers WHERE seller_id = $1 AND carrier_id = $2 AND is_active FOR SHARE
          `, [input.sellerId, carrier.id])
          if (!rowCount) throw new HttpError(400, 'INVALID_SELLER', 'Select a seller assigned to this carrier.')
        }
        const values = [input.sellerId, input.service, input.currency, input.markupType,
          input.markup, input.shippingCharge, input.surcharge, input.isActive, id ?? randomUUID(), carrier.id]
        // Rate Configuration Step 04 -> Write the rule and audit revision in the same transaction.
        const { rows: [saved] } = await client.query(id ? `
          UPDATE rate_configurations r SET seller_id = $1, service = $2, currency = $3,
            markup_type = $4, markup = $5, shipping_charge = $6, surcharge = $7,
            is_active = $8, updated_at = NOW(), revision = revision + 1
          WHERE id = $9 AND carrier_id = $10 RETURNING ${columns}
        ` : `
          INSERT INTO rate_configurations AS r
            (seller_id, service, currency, markup_type, markup, shipping_charge, surcharge, is_active, id, carrier_id)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${columns}
        `, values)
        await client.query(`
          INSERT INTO rate_configuration_history(configuration_id, revision, actor, before_change, after_change)
          VALUES ($1, $2, $3, $4, $5)
        `, [saved.id, saved.revision, actor, previous, saved])
        await client.query('COMMIT')
        return saved
      } catch (error) {
        await client.query('ROLLBACK')
        if (error.code === '23505') throw new HttpError(409, 'DUPLICATE_RATE_CONFIGURATION', 'A rate configuration already exists for this carrier, service, currency, and seller scope.')
        if (error.code === '23503' || error.code === '22P02' || error.code === '22003') {
          throw new HttpError(400, 'INVALID_SELLER', 'Select a valid seller.')
        }
        throw error
      } finally {
        client.release()
      }
    },
    async applicable(sellerId, carriers) {
      const { rows } = await pool.query(`
        SELECT ${columns}, c.code AS "carrierCode", r.service_key AS "serviceKey"
        FROM seller_carriers sc
        JOIN carriers c ON c.id = sc.carrier_id
        JOIN rate_configurations r ON r.carrier_id = c.id
          AND (r.seller_id IS NULL OR r.seller_id = sc.seller_id)
        WHERE sc.seller_id = $1 AND sc.is_active AND c.is_active
          AND c.code = ANY($2::text[]) AND r.is_active
        ORDER BY r.seller_id NULLS LAST
      `, [sellerId, carriers])
      return rows
    },
  }
}
