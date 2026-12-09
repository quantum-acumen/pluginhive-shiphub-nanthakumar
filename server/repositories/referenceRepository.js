import { randomUUID } from 'node:crypto'

export function createReferenceRepository(pool) {
  let sellerColumnInfoPromise

  function getSellerColumnInfo() {
    sellerColumnInfoPromise ??= pool
      .query(`
        SELECT column_name AS "columnName",
               data_type AS "dataType",
               is_nullable AS "isNullable",
               column_default AS "columnDefault",
               is_identity AS "isIdentity",
               character_maximum_length AS "maxLength"
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'sellers'
      `)
      .then(({ rows }) =>
        Object.fromEntries(rows.map((column) => [column.columnName, column])),
      )
    return sellerColumnInfoPromise
  }

  function generateSellerCode(maxLength) {
    const code = `SH${randomUUID().replaceAll('-', '').toUpperCase()}`
    return Number.isInteger(maxLength) ? code.slice(0, maxLength) : code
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
            s.created_at AS "createdAt",
            s.updated_at AS "updatedAt"
          FROM sellers s
          LEFT JOIN carriers c
            ON c.id = s.carrier_id
          ORDER BY s.created_at DESC
        `)
      return rows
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
          s.created_at AS "createdAt",
          s.updated_at AS "updatedAt"
        FROM sellers s
        LEFT JOIN carriers c ON c.id = s.carrier_id
        WHERE s.id::text = ANY($1::text[])
      `, [ids.map(String)])
      return rows
    },
    async createSeller(seller) {
      const columns = await getSellerColumnInfo()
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
      const { rows } = await pool.query(
        `INSERT INTO sellers (${fields.join(', ')})
         VALUES (${placeholders.join(', ')})
         RETURNING id`,
        values,
      )
      return this.getSeller(String(rows[0].id))
    },
    async updateSeller(id, changes) {
      const fields = {
        name: 'name',
        email: 'email',
        address: 'address',
        carrierId: 'carrier_id',
      }
      const entries = Object.entries(changes)
      const assignments = entries.map(
        ([field], index) => `${fields[field]} = $${index + 2}`,
      )
      const values = entries.map(([, value]) => value)
      await pool.query(
        `UPDATE sellers SET ${assignments.join(', ')}, updated_at = NOW()
         WHERE id = $1`,
        [id, ...values],
      )
      return this.getSeller(id)
    },
    async deleteSeller(id) {
      const result = await pool.query('DELETE FROM sellers WHERE id = $1', [id])
      return result.rowCount > 0
    },
    async listCarriers() {
      const { rows } = await pool.query(`
        SELECT c.id, c.name, c.contact_email AS "contactEmail", c.phone,
               c.created_at AS "createdAt", c.updated_at AS "updatedAt",
               COUNT(s.id)::int AS "sellerCount"
        FROM carriers c
        LEFT JOIN sellers s ON s.carrier_id = c.id
        GROUP BY c.id
        ORDER BY c.name
      `)
      return rows
    },
    async getCarrier(id) {
      const { rows } = await pool.query(`
        SELECT c.id, c.name, c.contact_email AS "contactEmail", c.phone,
               c.created_at AS "createdAt", c.updated_at AS "updatedAt",
               COUNT(s.id)::int AS "sellerCount"
        FROM carriers c
        LEFT JOIN sellers s ON s.carrier_id = c.id
        WHERE c.id = $1
        GROUP BY c.id
      `, [id])
      return rows[0] ?? null
    },
    async createCarrier(carrier) {
      const id = randomUUID()
      await pool.query(
        `INSERT INTO carriers (id, name, contact_email, phone)
         VALUES ($1, $2, $3, $4)`,
        [id, carrier.name, carrier.contactEmail, carrier.phone],
      )
      return this.getCarrier(id)
    },
    async updateCarrier(id, changes) {
      const fields = {
        name: 'name',
        contactEmail: 'contact_email',
        phone: 'phone',
      }
      const entries = Object.entries(changes)
      const assignments = entries.map(
        ([field], index) => `${fields[field]} = $${index + 2}`,
      )
      const values = entries.map(([, value]) => value)
      await pool.query(
        `UPDATE carriers SET ${assignments.join(', ')}, updated_at = NOW()
         WHERE id = $1`,
        [id, ...values],
      )
      return this.getCarrier(id)
    },
    async deleteCarrier(id) {
      const result = await pool.query('DELETE FROM carriers WHERE id = $1', [id])
      return result.rowCount > 0
    },
  }
}
