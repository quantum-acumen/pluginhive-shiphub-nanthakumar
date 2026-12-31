export function createMapplsUsageRepository(pool) {
  return {
    async reserve(monthlyLimit) {
      // Two adjacent minute buckets can admit at most 50 calls across all API replicas.
      const { rows } = await pool.query({
        text: `
          INSERT INTO mappls_request_usage AS usage (month, requests, minute, minute_requests)
          SELECT date_trunc('month', utc)::date, 1, date_trunc('minute', utc), 1
          FROM (SELECT statement_timestamp() AT TIME ZONE 'UTC' AS utc) clock
          ON CONFLICT (month) DO UPDATE SET
            requests = usage.requests + 1,
            minute = GREATEST(usage.minute, EXCLUDED.minute),
            minute_requests = CASE WHEN EXCLUDED.minute > usage.minute THEN 1 ELSE usage.minute_requests + 1 END
          WHERE usage.requests < $1 AND (EXCLUDED.minute > usage.minute OR usage.minute_requests < 25)
          RETURNING requests
        `,
        values: [monthlyLimit],
        query_timeout: 1500,
      })
      return rows[0]?.requests
    },
  }
}
