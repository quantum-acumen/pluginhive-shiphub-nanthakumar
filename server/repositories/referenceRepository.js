import { randomUUID } from 'node:crypto'
import { HttpError } from '../errors.js'
import { legacyNumericIdPattern, referenceIdPattern } from '../utils/regex.js'

export function createReferenceRepository(pool) {
  const columnInfo = new Map()

  function getColumnInfo(table) {
    if (!columnInfo.has(table)) columnInfo.set(table, pool
      .query(`
        SELECT column_name AS "columnName",
               data_type AS "dataType",
               is_nullable AS "isNullable",
               column_default AS "columnDefault",
               is_identity AS "isIdentity",
               character_maximum_length AS "maxLength"
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = $1
      `, [table])
      .then(({ rows }) =>
        Object.fromEntries(rows.map((column) => [column.columnName, column])),
      ))
    return columnInfo.get(table)
  }

  function generateSellerCode(maxLength) {
    const code = `SH${randomUUID().replaceAll('-', '').toUpperCase()}`
    return Number.isInteger(maxLength) ? code.slice(0, maxLength) : code
  }

  async function withAssignments(assignment, writeSeller) {
    if (!assignment) return writeSeller(pool)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const sellerId = await writeSeller(client)
      if (sellerId && assignment.legacyCarrierId) {
        await client.query(`
          INSERT INTO seller_carriers (seller_id, carrier_id) VALUES ($1, $2)
          ON CONFLICT (seller_id, carrier_id) DO NOTHING
        `, [sellerId, assignment.legacyCarrierId])
      } else if (sellerId) {
        const { ids, assignedBy } = assignment
        await client.query('SELECT id FROM sellers WHERE id = $1 FOR UPDATE', [sellerId])
        const { rows } = await client.query(`
          SELECT c.id FROM carriers c
          WHERE c.id::text = ANY($1::text[]) AND (
            c.is_active OR EXISTS (
              SELECT 1 FROM seller_carriers sc
              WHERE sc.seller_id = $2 AND sc.carrier_id = c.id AND sc.is_active
            )
          )
          FOR SHARE OF c
        `, [ids, sellerId])
        if (rows.length !== ids.length) {
          throw new HttpError(400, 'INVALID_CARRIER_ASSIGNMENT', 'Select active carriers.')
        }
        await client.query(`
          UPDATE seller_carriers SET is_active = FALSE, updated_at = NOW()
          WHERE seller_id = $1 AND is_active AND NOT (carrier_id::text = ANY($2::text[]))
        `, [sellerId, ids])
        await client.query(`
          INSERT INTO seller_carriers (seller_id, carrier_id, assigned_by)
          SELECT $1, id, $3 FROM carriers WHERE id::text = ANY($2::text[])
          ON CONFLICT (seller_id, carrier_id) DO UPDATE
            SET is_active = TRUE, assigned_by = EXCLUDED.assigned_by, updated_at = NOW()
            WHERE NOT seller_carriers.is_active
        `, [sellerId, ids, assignedBy])
      }
      await client.query('COMMIT')
      return sellerId
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  function legacyAssignment(input, assignment) {
    const id = input.carrierId ?? ''
    if (assignment || !(referenceIdPattern.test(id) || legacyNumericIdPattern.test(id))) return assignment
    return { legacyCarrierId: input.carrierId }
  }

  const assignedCarrierIds = `ARRAY(
    SELECT sc.carrier_id::text FROM seller_carriers sc
    WHERE sc.seller_id = s.id AND sc.is_active ORDER BY sc.carrier_id
  ) AS "carrierIds"`
  const sellerCategoryFields = `s.business_categories AS "businessCategories",
    s.other_business_category AS "otherBusinessCategory"`

  const carrierIntegrationFields = `EXISTS (SELECT 1 FROM carrier_services cs WHERE cs.carrier_id = c.id) AS "hasRateIntegration",
    (SELECT cs.name FROM carrier_services cs WHERE cs.carrier_id = c.id AND cs.is_active
      ORDER BY cs.created_at, cs.id LIMIT 1) AS "serviceName"`
  const carrierFields = `c.id::text AS id, c.name, c.code, c.carrier_code AS "carrierCode",
    c.tracking_url_template AS "trackingUrlTemplate", c.is_active AS "isActive",
    c.shipping_capabilities AS "shippingCapabilities", c.contact_email AS "contactEmail", c.phone, c.created_at AS "createdAt", c.updated_at AS "updatedAt", ${carrierIntegrationFields}`

  async function filteredPage({ from, fields, filters, values, sort, page, pageSize, alias }) {
    const sorting = { name: `${alias}.name ASC`, newest: `${alias}.created_at DESC`, oldest: `${alias}.created_at ASC` }
    const order = sorting[sort]
    const { rows: [result] } = await pool.query(`
      SELECT (SELECT COUNT(*)::integer ${from} WHERE ${filters}) AS total,
        COALESCE((SELECT jsonb_agg(to_jsonb(items)) FROM (
          SELECT ${fields} ${from} WHERE ${filters}
          ORDER BY ${order}, ${alias}.id
          LIMIT $${values.length + 1} OFFSET $${values.length + 2}
        ) items), '[]'::jsonb) AS data
    `, [...values, pageSize, (page - 1) * pageSize])
    return result
  }

  return {
    async listSellers() {
      const { rows } = await pool.query(`
          SELECT
            s.id::text AS id,
            s.name,
            s.email AS email,
            s.address,
            s.is_active AS "isActive",
            s.carrier_id::text AS "carrierId",
            c.name AS "carrierName",
            ${assignedCarrierIds},
            ${sellerCategoryFields},
            s.created_at AS "createdAt",
            s.updated_at AS "updatedAt"
          FROM sellers s
          LEFT JOIN carriers c
            ON c.id = s.carrier_id
          ORDER BY s.created_at DESC
        `)
      return rows
    },
    listSellersPage(filters) {
      const { name, email, isActive, assignmentId, createdFrom, createdTo, activeIds, inactiveIds,
        businessCategory, otherBusinessCategory } = filters
      return filteredPage({
        ...filters, alias: 's',
        from: 'FROM sellers s LEFT JOIN carriers c ON c.id = s.carrier_id',
        fields: `s.id::text AS id, s.name, s.email, s.address, s.is_active AS "isActive",
          s.carrier_id::text AS "carrierId", c.name AS "carrierName",
          ${assignedCarrierIds}, ${sellerCategoryFields}, s.created_at AS "createdAt", s.updated_at AS "updatedAt"`,
        filters: `($1::text IS NULL OR strpos(lower(s.name), lower($1)) > 0)
          AND ($2::text IS NULL OR strpos(lower(s.email), lower($2)) > 0)
          AND ($3::boolean IS NULL OR CASE
            WHEN s.id::text = ANY($7::text[]) THEN TRUE
            WHEN s.id::text = ANY($8::text[]) THEN FALSE ELSE s.is_active END = $3)
          AND ($4::text IS NULL OR EXISTS (
            SELECT 1 FROM seller_carriers sc WHERE sc.seller_id = s.id AND sc.carrier_id::text = $4 AND sc.is_active
          ))
          AND ($5::date IS NULL OR s.created_at >= ($5::timestamp AT TIME ZONE 'UTC'))
          AND ($6::date IS NULL OR s.created_at < (($6::date + 1)::timestamp AT TIME ZONE 'UTC'))
          AND ($9::text IS NULL OR s.business_categories @> ARRAY[$9::text])
          AND ($10::text IS NULL OR strpos(lower(s.other_business_category), lower($10)) > 0)`,
        values: [name, email, isActive, assignmentId, createdFrom, createdTo, activeIds, inactiveIds,
          businessCategory, otherBusinessCategory],
      })
    },
    async getSeller(id) {
      const { rows } = await pool.query(`
    SELECT
      s.id::text AS id,
      s.name,
      s.email,
      s.address,
      s.is_active AS "isActive",
      s.carrier_id::text AS "carrierId",
      c.name AS "carrierName",
            ${assignedCarrierIds},
      ${sellerCategoryFields},
      s.created_at AS "createdAt",
      s.updated_at AS "updatedAt"
    FROM sellers s
    LEFT JOIN carriers c
      ON c.id = s.carrier_id
    WHERE s.id = $1
  `, [id])
  return rows[0] ?? null
    },
    async getSellersByIds(ids) {
      if (!ids.length) return []
      const { rows } = await pool.query(`
        SELECT
          s.id::text AS id,
          s.name,
          s.email AS email,
          s.address,
          s.is_active AS "isActive",
          s.carrier_id::text AS "carrierId",
          c.name AS "carrierName",
            ${assignedCarrierIds},
          ${sellerCategoryFields},
          s.created_at AS "createdAt",
          s.updated_at AS "updatedAt"
        FROM sellers s
        LEFT JOIN carriers c ON c.id = s.carrier_id
        WHERE s.id::text = ANY($1::text[])
      `, [ids.map(String)])
      return rows
    },
    async createSeller(seller, assignment) {
      const columns = await getColumnInfo('sellers')
      const idColumn = columns.id
      const numericTypes = new Set(['smallint', 'integer', 'bigint'])
      const hasGeneratedNumericId =
        numericTypes.has(idColumn?.dataType) &&
        (idColumn?.columnDefault !== null || idColumn?.isIdentity === 'YES')
      const hasUuidId = idColumn?.dataType === 'uuid'
      if (!hasUuidId && !hasGeneratedNumericId) {
        throw new Error(
          'The sellers.id column must be UUID or an auto-generated integer.',
        )
      }

      const fields = ['name', 'email', 'address', 'carrier_id']
      const values = [seller.name, seller.email, seller.address, seller.carrierId]
      if (seller.businessCategories !== undefined) {
        fields.push('business_categories', 'other_business_category')
        values.push(seller.businessCategories, seller.otherBusinessCategory)
      }
      if (hasUuidId) {
        fields.unshift('id')
        values.unshift(randomUUID())
      }

      const sellerCodeColumn = columns.seller_code
      if (
        sellerCodeColumn &&
        sellerCodeColumn.isNullable === 'NO' &&
        sellerCodeColumn.columnDefault === null &&
        sellerCodeColumn.isIdentity !== 'YES'
      ) {
        fields.push('seller_code')
        values.push(generateSellerCode(sellerCodeColumn.maxLength))
      }

      const placeholders = values.map((_, index) => `$${index + 1}`)
      const id = await withAssignments(legacyAssignment(seller, assignment), async (client) => {
        const { rows } = await client.query(
          `INSERT INTO sellers (${fields.join(', ')})
           VALUES (${placeholders.join(', ')})
           RETURNING id`,
          values,
        )
        return rows[0].id
      })
      return this.getSeller(String(id))
    },
    async updateSeller(id, changes, assignment) {
      const fields = {
        name: 'name',
        email: 'email',
        address: 'address',
        carrierId: 'carrier_id',
        businessCategories: 'business_categories',
        otherBusinessCategory: 'other_business_category',
      }
      const entries = Object.entries(changes)
      const assignments = entries.map(
        ([field], index) => `${fields[field]} = $${index + 2}`,
      )
      const values = entries.map(([, value]) => value)
      const savedId = await withAssignments(legacyAssignment(changes, assignment), async (client) => {
        const { rows } = entries.length
          ? await client.query(
            `UPDATE sellers SET ${assignments.join(', ')}, updated_at = NOW()
             WHERE id = $1 RETURNING id`,
            [id, ...values],
          )
          : await client.query('SELECT id FROM sellers WHERE id = $1 FOR UPDATE', [id])
        return rows[0]?.id
      })
      return savedId ? this.getSeller(id) : null
    },
    async listPermittedCarriers(id, { includeServices = false } = {}) {
      const serviceSummaries = includeServices ? `, c.is_active AS "isActive",
        COALESCE((
          SELECT jsonb_agg(to_jsonb(summary) ORDER BY lower(summary.name), summary.id)
          FROM (
            SELECT s.id::text AS id, s.name,
              min(r.delivery_days) AS "minimumDeliveryDays", max(r.delivery_days) AS "maximumDeliveryDays",
              LEAST(max(r.maximum_weight_kg), (c.shipping_capabilities ->> 'maximumWeightKg')::numeric) AS "maximumWeightKg",
              array_agg(DISTINCT r.currency ORDER BY r.currency) AS currencies
            FROM carrier_services s
            JOIN carrier_rate_configurations r ON r.service_id = s.id
            WHERE s.carrier_id = c.id AND s.is_active AND r.is_active AND r.shipment_type = 'DOMESTIC'
              AND r.effective_start <= (now() AT TIME ZONE 'UTC')::date
              AND (r.effective_end IS NULL OR r.effective_end >= (now() AT TIME ZONE 'UTC')::date)
              AND r.minimum_weight_kg <= LEAST(r.maximum_weight_kg, (c.shipping_capabilities ->> 'maximumWeightKg')::numeric)
              AND (c.shipping_capabilities IS NULL OR (
                c.shipping_capabilities -> 'shipmentTypes' ? 'DOMESTIC'
                AND (c.shipping_capabilities -> 'services' = '[]'::jsonb
                  OR c.shipping_capabilities -> 'services' ? lower(btrim(s.name)))
              ))
            GROUP BY s.id, s.name
          ) summary
        ), '[]'::jsonb) AS services` : ''
      const { rows } = await pool.query(`
        SELECT c.id::text AS id, c.name, c.code, c.shipping_capabilities AS "shippingCapabilities",
          ${carrierIntegrationFields}${serviceSummaries}
        FROM carriers c
        JOIN seller_carriers sc ON sc.carrier_id = c.id
        WHERE sc.seller_id = $1 AND sc.is_active AND c.is_active
        ORDER BY c.code
      `, [id])
      return rows
    },
    async deleteSeller(id) {
      const result = await pool.query('DELETE FROM sellers WHERE id = $1', [id])
      return result.rowCount > 0
    },
    async listCarriers() {
      const { rows } = await pool.query(`
        SELECT ${carrierFields}, COUNT(sc.seller_id)::int AS "sellerCount"
        FROM carriers c
        LEFT JOIN seller_carriers sc ON sc.carrier_id = c.id AND sc.is_active
        GROUP BY c.id
        ORDER BY c.name
      `)
      return rows
    },
    listCarriersPage(filters) {
      const { name, service, isActive, assignmentId } = filters
      return filteredPage({
        ...filters, alias: 'c',
        from: 'FROM carriers c',
        fields: `${carrierFields}, (SELECT count(*)::integer FROM seller_carriers sc
          WHERE sc.carrier_id = c.id AND sc.is_active) AS "sellerCount"`,
        filters: `($1::text IS NULL OR strpos(lower(c.name), lower($1)) > 0)
          AND ($2::text IS NULL OR EXISTS (
            SELECT 1 FROM carrier_services service WHERE service.carrier_id = c.id
              AND strpos(lower(service.name), lower($2)) > 0
          ))
          AND ($3::boolean IS NULL OR c.is_active = $3)
          AND ($4::text IS NULL OR EXISTS (
            SELECT 1 FROM seller_carriers sc WHERE sc.carrier_id = c.id AND sc.seller_id::text = $4 AND sc.is_active
          ))`,
        values: [name, service, isActive, assignmentId],
      })
    },
    async getCarrier(id) {
      const { rows } = await pool.query(`
        SELECT ${carrierFields}, COUNT(sc.seller_id)::int AS "sellerCount"
        FROM carriers c
        LEFT JOIN seller_carriers sc ON sc.carrier_id = c.id AND sc.is_active
        WHERE c.id = $1
        GROUP BY c.id
      `, [id])
      return rows[0] ?? null
    },
    async createCarrier(carrier) {
      const { id } = await getColumnInfo('carriers')
      const fields = ['name', 'contact_email', 'phone', 'code', 'carrier_code', 'tracking_url_template', 'is_active', 'shipping_capabilities']
      const values = [
        carrier.name, carrier.contactEmail, carrier.phone, carrier.code,
        carrier.code.toUpperCase(), carrier.trackingUrlTemplate, carrier.isActive ?? true, carrier.shippingCapabilities ?? null,
      ]
      if (id.dataType === 'uuid') {
        fields.unshift('id')
        values.unshift(randomUUID())
      }
      const placeholders = values.map((_, index) => `$${index + 1}`)
      const { rows } = await pool.query(
        `INSERT INTO carriers (${fields.join(', ')})
         VALUES (${placeholders.join(', ')}) RETURNING id::text AS id`,
        values,
      )
      return this.getCarrier(rows[0].id)
    },
    async updateCarrier(id, changes) {
      const fields = {
        name: 'name',
        contactEmail: 'contact_email',
        phone: 'phone',
        code: 'code',
        trackingUrlTemplate: 'tracking_url_template',
        isActive: 'is_active',
        shippingCapabilities: 'shipping_capabilities',
      }
      const entries = Object.entries(changes)
      const assignments = entries.map(
        ([field], index) => `${fields[field]} = $${index + 2}`,
      )
      const values = entries.map(([, value]) => value)
      const codeParameter = entries.findIndex(([field]) => field === 'code') + 2
      const updatesCode = codeParameter > 1
      if (updatesCode) {
        assignments.push(
          `carrier_code = CASE WHEN code <> $${codeParameter} THEN upper($${codeParameter}) ELSE carrier_code END`,
        )
      }
      const codeCheck = updatesCode ? `AND (code = $${codeParameter} OR NOT EXISTS (SELECT 1 FROM carrier_services WHERE carrier_id = carriers.id))` : ''
      const result = await pool.query(
        `UPDATE carriers SET ${assignments.join(', ')}, updated_at = NOW()
         WHERE id = $1 ${codeCheck}`,
        [id, ...values],
      )
      const carrier = await this.getCarrier(id)
      if (carrier && codeCheck && !result.rowCount) {
        throw new HttpError(409, 'CARRIER_CODE_IMMUTABLE', 'The integration code of a configured carrier cannot be changed.')
      }
      return carrier
    },
    async deleteCarrier(id) {
      const result = await pool.query('UPDATE carriers SET is_active = FALSE, updated_at = NOW() WHERE id = $1', [id])
      return result.rowCount > 0
    },
  }
}
