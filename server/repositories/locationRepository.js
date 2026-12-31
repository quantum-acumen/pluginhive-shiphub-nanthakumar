export function createLocationRepository(pool) {
  return {
    async states() {
      const { rows } = await pool.query('SELECT id, name FROM location_states ORDER BY name, id')
      return rows
    },
    async cities(stateId, search) {
      const result = await pool.query(`
        SELECT id, name FROM location_cities
        WHERE state_id = $1 AND ($2 = '' OR strpos(name_key, $2) > 0)
        ORDER BY name, id LIMIT 51
      `, [stateId, search])
      return { cities: result.rows.slice(0, 50), hasMore: result.rows.length > 50 }
    },
    async postalLocations(pincode) {
      const { rows } = await pool.query(`
        SELECT s.id AS "stateId", s.name AS state, c.id AS "cityId", c.name AS city, p.locality
        FROM location_post_offices p JOIN location_states s ON s.id = p.state_id
        LEFT JOIN location_cities c ON c.id = p.city_id
        WHERE p.pincode = $1
        UNION ALL
        SELECT s.id, s.name, c.id, c.name, NULL
        FROM location_pin_settlements p JOIN location_states s ON s.id = p.state_id
        JOIN location_cities c ON c.id = p.city_id
        WHERE p.pincode = $1
        ORDER BY state, city, locality
      `, [pincode])
      return rows
    },
    async hasCatalogue() {
      const { rowCount } = await pool.query('SELECT 1 FROM location_catalog WHERE id = 1')
      return rowCount > 0
    },
    async hasCity(stateId, city) {
      const { rowCount } = await pool.query('SELECT 1 FROM location_cities WHERE state_id = $1 AND name_key = $2', [stateId, city])
      return rowCount > 0
    },
  }
}
