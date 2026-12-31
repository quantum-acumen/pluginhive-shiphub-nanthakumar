import pg from 'pg'
import { randomUUID } from 'node:crypto'

const { Pool } = pg

export function createTrackingDatabase({ connectionString, connectionTimeoutMs = 5000, poolMax = 10 }) {
  if (!connectionString) throw new Error('TRACKING_DATABASE_URL is required.')
  const pool = new Pool({ connectionString, connectionTimeoutMillis: connectionTimeoutMs, max: poolMax, statement_timeout: 10_000 })
  return {
    pool,
    async initialize() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS tracking_events (
          event_id text PRIMARY KEY,
          event_type text NOT NULL,
          version integer NOT NULL,
          correlation_id text NOT NULL,
          status text NOT NULL CHECK (status IN ('processing', 'completed')),
          payload jsonb NOT NULL,
          last_error text,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        );
        ALTER TABLE tracking_events ADD COLUMN IF NOT EXISTS lease_token uuid;
        ALTER TABLE tracking_events ADD COLUMN IF NOT EXISTS lease_until timestamptz;
        CREATE TABLE IF NOT EXISTS shipment_documents (
          shipment_id text NOT NULL,
          document_type text NOT NULL CHECK (document_type IN ('label', 'manifest')),
          order_id text NOT NULL,
          seller_id text NOT NULL,
          object_key text NOT NULL UNIQUE,
          reference text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (shipment_id, document_type)
        );
        CREATE INDEX IF NOT EXISTS shipment_documents_order_type_idx
          ON shipment_documents (order_id, document_type, created_at DESC, shipment_id);
      `)
    },
    async beginEvent(message) {
      if (message.type === 'carrier.tracking-received') {
        const { carrierCode, event } = message.payload
        const legacy = await pool.query(`
          SELECT 1 FROM tracking_events WHERE event_id = $1 AND status = 'completed'
            AND lower(payload->>'carrierCode') = $2 AND payload #>> '{event,trackingNumber}' = $3
        `, [`carrier:${event.eventId}`, carrierCode.toLowerCase(), event.trackingNumber])
        if (legacy.rowCount) return { completed: true }
      }
      const leaseToken = randomUUID()
      const result = await pool.query(`
        INSERT INTO tracking_events (event_id, event_type, version, correlation_id, status, payload, lease_token, lease_until)
        VALUES ($1, $2, $3, $4, 'processing', $5::jsonb, $6, clock_timestamp() + interval '60 seconds')
        ON CONFLICT (event_id) DO UPDATE
          SET last_error = NULL, updated_at = now(), lease_token = EXCLUDED.lease_token,
              lease_until = clock_timestamp() + interval '60 seconds'
          WHERE tracking_events.status = 'processing'
            AND (tracking_events.lease_until IS NULL OR tracking_events.lease_until <= clock_timestamp())
        RETURNING status
      `, [message.eventId, message.type, message.version, message.correlationId, JSON.stringify(message.payload), leaseToken])
      if (result.rowCount) return { leaseToken }
      const { rows } = await pool.query('SELECT status FROM tracking_events WHERE event_id = $1', [message.eventId])
      return rows[0]?.status === 'completed' ? { completed: true } : { deferred: true }
    },
    async finishEvent(eventId, leaseToken) {
      const result = await pool.query(`
        UPDATE tracking_events SET status = 'completed', last_error = NULL, updated_at = now(), lease_token = NULL, lease_until = NULL
        WHERE event_id = $1 AND lease_token = $2 AND lease_until > clock_timestamp()
      `, [eventId, leaseToken])
      if (!result.rowCount) throw new Error('Tracking event lease was lost.')
    },
    async failEvent(eventId, leaseToken, error) {
      await pool.query(`
        UPDATE tracking_events SET last_error = $3, updated_at = now(), lease_token = NULL, lease_until = NULL
        WHERE event_id = $1 AND lease_token = $2
      `, [eventId, leaseToken, String(error?.message ?? error).slice(0, 1000)])
    },
    async saveDocument(document) {
      const result = await pool.query(`
        INSERT INTO shipment_documents (shipment_id, document_type, order_id, seller_id, object_key, reference)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (shipment_id, document_type) DO UPDATE
          SET object_key = EXCLUDED.object_key, reference = EXCLUDED.reference
        RETURNING *
      `, [document.shipmentId, document.documentType, document.orderId, document.sellerId, document.objectKey, document.reference])
      return result.rows[0]
    },
    async findDocument(orderId, documentType, scope) {
      const result = scope ? await pool.query(`
        SELECT object_key FROM shipment_documents
        WHERE order_id = $1 AND document_type = $2 AND shipment_id = $3 AND seller_id = $4
      `, [orderId, documentType, scope.shipmentId, scope.sellerId]) : await pool.query(`
        SELECT object_key FROM shipment_documents WHERE order_id = $1 AND document_type = $2
        ORDER BY created_at DESC, shipment_id LIMIT 1
      `, [orderId, documentType])
      return result.rows[0] ?? null
    },
  }
}
