import pg from 'pg'

const { Pool } = pg

export function createTrackingDatabase({ connectionString, connectionTimeoutMs = 5000, poolMax = 10 }) {
  if (!connectionString) throw new Error('TRACKING_DATABASE_URL is required.')
  const pool = new Pool({ connectionString, connectionTimeoutMillis: connectionTimeoutMs, max: poolMax })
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
      `)
    },
    // Tracking Step 04.1 -> Completed IDs skip processing. Concurrent deliveries of an unfinished ID can both proceed.
    async beginEvent(message) {
      const result = await pool.query(`
        INSERT INTO tracking_events (event_id, event_type, version, correlation_id, status, payload)
        VALUES ($1, $2, $3, $4, 'processing', $5::jsonb)
        ON CONFLICT (event_id) DO UPDATE
          SET status = 'processing', last_error = NULL, updated_at = now()
          WHERE tracking_events.status <> 'completed'
        RETURNING status
      `, [message.eventId, message.type, message.version, message.correlationId, JSON.stringify(message.payload)])
      if (!result.rowCount) return { completed: true }
      return { completed: false }
    },
    async finishEvent(eventId) {
      await pool.query("UPDATE tracking_events SET status = 'completed', last_error = NULL, updated_at = now() WHERE event_id = $1", [eventId])
    },
    async failEvent(eventId, error) {
      await pool.query('UPDATE tracking_events SET last_error = $2, updated_at = now() WHERE event_id = $1', [eventId, String(error?.message ?? error).slice(0, 1000)])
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
    async findDocument(orderId, documentType) {
      const result = await pool.query('SELECT * FROM shipment_documents WHERE order_id = $1 AND document_type = $2', [orderId, documentType])
      return result.rows[0] ?? null
    },
  }
}
