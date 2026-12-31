CREATE TABLE IF NOT EXISTS carriers (
  id UUID PRIMARY KEY,
  name VARCHAR(120) NOT NULL UNIQUE,
  contact_email VARCHAR(254),
  phone VARCHAR(40),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT carriers_name_not_blank CHECK (length(trim(name)) > 0)
);

-- Use the existing carrier ID type when creating a missing sellers table.
DO $migration$
DECLARE carrier_id_type TEXT;
BEGIN
  SELECT format_type(atttypid, atttypmod) INTO carrier_id_type
  FROM pg_attribute WHERE attrelid = 'carriers'::regclass AND attname = 'id';

  EXECUTE format($schema$
    CREATE TABLE IF NOT EXISTS sellers (
      id UUID PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      email VARCHAR(254) NOT NULL UNIQUE,
      address TEXT,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      carrier_id %s REFERENCES carriers(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT sellers_name_not_blank CHECK (length(trim(name)) > 0)
    )
  $schema$, carrier_id_type);
END
$migration$;

ALTER TABLE sellers ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;

CREATE INDEX IF NOT EXISTS sellers_carrier_id_idx ON sellers(carrier_id);

ALTER TABLE carriers ADD COLUMN IF NOT EXISTS code VARCHAR(40);
ALTER TABLE carriers ADD COLUMN IF NOT EXISTS carrier_code VARCHAR(30);
ALTER TABLE carriers ADD COLUMN IF NOT EXISTS tracking_url_template VARCHAR(500);
ALTER TABLE carriers ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE carriers ADD COLUMN IF NOT EXISTS contact_email VARCHAR(254);
ALTER TABLE carriers ADD COLUMN IF NOT EXISTS phone VARCHAR(40);
ALTER TABLE carriers ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE UNIQUE INDEX IF NOT EXISTS carriers_code_idx ON carriers(code);

-- Reuse existing integration records, including legacy carrier codes.
WITH candidates AS (
  SELECT c.id, c.created_at, integrations.code,
         lower(to_jsonb(c)->>'carrier_code') = integrations.code AS legacy_code_match
  FROM carriers c
  CROSS JOIN (VALUES ('swiftship'), ('parcelpost'), ('greenfreight')) AS integrations(code)
  WHERE c.code IS NULL
    AND COALESCE(
      CASE WHEN lower(to_jsonb(c)->>'carrier_code') IN ('swiftship', 'parcelpost', 'greenfreight')
        THEN lower(to_jsonb(c)->>'carrier_code') END,
      lower(c.name)
    ) = integrations.code
), matches AS (
  SELECT DISTINCT ON (code) id, code FROM candidates
  ORDER BY code, legacy_code_match DESC NULLS LAST, created_at, id
)
UPDATE carriers c SET code = matches.code
FROM matches
WHERE c.id = matches.id
  AND NOT EXISTS (SELECT 1 FROM carriers existing WHERE existing.code = matches.code);

DO $migration$
DECLARE seller_id_type TEXT;
DECLARE carrier_id_type TEXT;
DECLARE optional_column TEXT;
BEGIN
  SELECT format_type(atttypid, atttypmod) INTO seller_id_type
  FROM pg_attribute WHERE attrelid = 'sellers'::regclass AND attname = 'id';
  SELECT format_type(atttypid, atttypmod) INTO carrier_id_type
  FROM pg_attribute WHERE attrelid = 'carriers'::regclass AND attname = 'id';

  FOR optional_column IN
    SELECT attname FROM pg_attribute
    WHERE attrelid = 'carriers'::regclass AND NOT attisdropped
      AND attname = 'tracking_url_template' AND attnotnull
  LOOP
    EXECUTE format('ALTER TABLE carriers ALTER COLUMN %I DROP NOT NULL', optional_column);
  END LOOP;

  IF carrier_id_type = 'uuid' THEN
    INSERT INTO carriers (id, name, code, carrier_code) VALUES
      ('a9019f38-2e9b-43ef-9444-0848e9493c3d', 'SwiftShip', 'swiftship', 'SWIFTSHIP'),
      ('7e8d0369-e6c4-4594-8478-1b5300209909', 'ParcelPost', 'parcelpost', 'PARCELPOST'),
      ('b31a857d-ab38-49cf-a07e-42aac2b66b33', 'GreenFreight', 'greenfreight', 'GREENFREIGHT')
    ON CONFLICT DO NOTHING;
  ELSE
    INSERT INTO carriers (name, code, carrier_code)
    SELECT integration.name, integration.code, upper(integration.code)
    FROM (VALUES ('SwiftShip', 'swiftship'), ('ParcelPost', 'parcelpost'),
                 ('GreenFreight', 'greenfreight')) AS integration(name, code)
    WHERE NOT EXISTS (SELECT 1 FROM carriers WHERE carriers.code = integration.code)
    ON CONFLICT DO NOTHING;
  END IF;

  EXECUTE format('CREATE TABLE IF NOT EXISTS seller_carriers (
    seller_id %s NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
    carrier_id %s NOT NULL REFERENCES carriers(id) ON DELETE RESTRICT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    assigned_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (seller_id, carrier_id)
  )', seller_id_type, carrier_id_type);

  FOR optional_column IN
    SELECT attname FROM pg_attribute
    WHERE attrelid = 'seller_carriers'::regclass AND NOT attisdropped
      AND attname IN ('account_reference', 'account_number') AND attnotnull
  LOOP
    EXECUTE format('ALTER TABLE seller_carriers ALTER COLUMN %I DROP NOT NULL', optional_column);
  END LOOP;
END
$migration$;

-- Fill missing codes without changing identifiers already in use.
DO $migration$
DECLARE carrier RECORD;
DECLARE base_code TEXT;
DECLARE next_code TEXT;
DECLARE next_legacy_code TEXT;
DECLARE suffix INTEGER;
BEGIN
  FOR carrier IN
    SELECT id, name, code, carrier_code FROM carriers
    WHERE code IS NULL OR carrier_code IS NULL
    ORDER BY carrier_code NULLS LAST, id
  LOOP
    next_code := carrier.code;
    IF next_code IS NULL THEN
      base_code := COALESCE(NULLIF(trim(BOTH '_' FROM regexp_replace(
        lower(COALESCE(carrier.carrier_code, carrier.name)), '[^a-z0-9_-]+', '_', 'g'
      )), ''), 'carrier');
      next_code := left(base_code, 30);
      suffix := 0;
      WHILE EXISTS (
        SELECT 1 FROM carriers c WHERE c.id <> carrier.id
          AND (c.code = next_code OR lower(c.carrier_code) = next_code)
      ) LOOP
        suffix := suffix + 1;
        next_code := left(base_code, 18) || '_' || left(md5(carrier.id::text || ':' || suffix), 11);
      END LOOP;
    END IF;

    next_legacy_code := carrier.carrier_code;
    IF next_legacy_code IS NULL THEN
      base_code := upper(next_code);
      next_legacy_code := left(base_code, 30);
      suffix := 0;
      WHILE EXISTS (
        SELECT 1 FROM carriers c WHERE c.id <> carrier.id AND upper(c.carrier_code) = next_legacy_code
      ) LOOP
        suffix := suffix + 1;
        next_legacy_code := left(base_code, 18) || '_' || upper(left(md5(carrier.id::text || ':' || suffix), 11));
      END LOOP;
    END IF;

    UPDATE carriers SET code = next_code, carrier_code = next_legacy_code WHERE id = carrier.id;
  END LOOP;
END
$migration$;

ALTER TABLE carriers ALTER COLUMN code SET NOT NULL;
ALTER TABLE carriers ALTER COLUMN carrier_code SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS carriers_carrier_code_key ON carriers(carrier_code);

ALTER TABLE seller_carriers ADD COLUMN IF NOT EXISTS assigned_by TEXT;
ALTER TABLE seller_carriers ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE seller_carriers ADD COLUMN IF NOT EXISTS is_active BOOLEAN;
-- Only initialise permissions that have not been migrated, so later revocations survive startup.
UPDATE seller_carriers sc
SET is_active = COALESCE((to_jsonb(sc)->>'is_enabled')::boolean, TRUE)
WHERE sc.is_active IS NULL;
ALTER TABLE seller_carriers ALTER COLUMN is_active SET DEFAULT TRUE;
ALTER TABLE seller_carriers ALTER COLUMN is_active SET NOT NULL;

CREATE INDEX IF NOT EXISTS seller_carriers_active_carrier_idx
  ON seller_carriers(carrier_id, seller_id) WHERE is_active;

INSERT INTO seller_carriers (seller_id, carrier_id)
SELECT id, carrier_id FROM sellers WHERE carrier_id IS NOT NULL
ON CONFLICT (seller_id, carrier_id) DO NOTHING;

CREATE INDEX IF NOT EXISTS sellers_created_id_idx ON sellers(created_at, id);
CREATE INDEX IF NOT EXISTS carriers_created_id_idx ON carriers(created_at, id);

ALTER TABLE sellers
  ADD COLUMN IF NOT EXISTS business_categories TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE sellers
  ADD COLUMN IF NOT EXISTS other_business_category VARCHAR(80)
    CHECK (CASE WHEN 'Other' = ANY(business_categories)
      THEN other_business_category IS NOT NULL AND LENGTH(TRIM(other_business_category)) > 0
      ELSE other_business_category IS NULL END);

CREATE INDEX IF NOT EXISTS sellers_business_categories_idx ON sellers USING GIN (business_categories);

-- A NULL policy preserves the existing domestic carrier integration.
ALTER TABLE carriers ADD COLUMN IF NOT EXISTS shipping_capabilities JSONB
  CHECK (shipping_capabilities IS NULL OR jsonb_typeof(shipping_capabilities) = 'object');

-- Match the carrier key type in both fresh and legacy installations.
DO $migration$
DECLARE carrier_id_type TEXT;
BEGIN
  SELECT format_type(atttypid, atttypmod) INTO carrier_id_type
  FROM pg_attribute WHERE attrelid = 'carriers'::regclass AND attname = 'id';

  EXECUTE format('CREATE TABLE IF NOT EXISTS carrier_services (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    carrier_id %s NOT NULL REFERENCES carriers(id) ON DELETE RESTRICT,
    code VARCHAR(120) NOT NULL CHECK (code ~ ''^[a-z0-9][a-z0-9_-]*$''),
    name VARCHAR(120) NOT NULL CHECK (length(btrim(name)) > 0),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (carrier_id, code)
  )', carrier_id_type);
END
$migration$;

CREATE UNIQUE INDEX IF NOT EXISTS carrier_services_carrier_name_idx
  ON carrier_services (carrier_id, lower(btrim(name)));

-- Older service tables use identity-generated numeric IDs and predate updated_at.
ALTER TABLE carrier_services ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

DO $migration$
DECLARE service_id_type TEXT;
BEGIN
  SELECT format_type(atttypid, atttypmod) INTO service_id_type
  FROM pg_attribute WHERE attrelid = 'carrier_services'::regclass AND attname = 'id';

  IF service_id_type = 'uuid' THEN
    ALTER TABLE carrier_services ALTER COLUMN id SET DEFAULT gen_random_uuid();
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'carrier_services'::regclass AND attname = 'code'
      AND atttypid = 'varchar'::regtype AND atttypmod BETWEEN 5 AND 123
  ) THEN
    ALTER TABLE carrier_services ALTER COLUMN code TYPE VARCHAR(120);
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'carrier_services'::regclass AND attname = 'max_weight_kg' AND NOT attisdropped
  ) THEN
    -- Keep existing values and let new services use their own rate configurations for limits.
    ALTER TABLE carrier_services ALTER COLUMN max_weight_kg SET DEFAULT 500;
  END IF;

  EXECUTE format($schema$
CREATE TABLE IF NOT EXISTS carrier_rate_configurations (
  id UUID PRIMARY KEY,
  service_id %s NOT NULL REFERENCES carrier_services(id) ON DELETE RESTRICT,
  shipment_type TEXT NOT NULL CHECK (shipment_type IN ('DOMESTIC', 'INTERNATIONAL')),
  zone VARCHAR(120) NOT NULL CHECK (length(btrim(zone)) > 0),
  currency VARCHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  pricing_type TEXT NOT NULL CHECK (pricing_type IN ('linear', 'slab')),
  base_price NUMERIC(11, 4),
  price_per_kg NUMERIC(11, 4),
  surcharge NUMERIC(11, 4) CHECK (surcharge BETWEEN 0 AND 1000000),
  customs_processing_fee NUMERIC(11, 4) CHECK (customs_processing_fee BETWEEN 0 AND 1000000),
  estimated_duties_and_taxes NUMERIC(11, 4) CHECK (estimated_duties_and_taxes BETWEEN 0 AND 1000000),
  minimum_weight_kg NUMERIC(6, 3) NOT NULL CHECK (minimum_weight_kg >= 0),
  maximum_weight_kg NUMERIC(6, 3) NOT NULL CHECK (maximum_weight_kg > 0 AND maximum_weight_kg <= 500),
  volumetric_divisor INTEGER NOT NULL CHECK (volumetric_divisor BETWEEN 1 AND 1000000),
  rounding_increment_kg NUMERIC(6, 3) CHECK (rounding_increment_kg > 0),
  maximum_length_cm NUMERIC(6, 3) NOT NULL CHECK (maximum_length_cm > 0 AND maximum_length_cm <= 300),
  maximum_width_cm NUMERIC(6, 3) NOT NULL CHECK (maximum_width_cm > 0 AND maximum_width_cm <= 300),
  maximum_height_cm NUMERIC(6, 3) NOT NULL CHECK (maximum_height_cm > 0 AND maximum_height_cm <= 300),
  origins TEXT[] NOT NULL DEFAULT '{}',
  destinations TEXT[] NOT NULL DEFAULT '{}',
  origin_countries TEXT[] NOT NULL DEFAULT '{}',
  destination_countries TEXT[] NOT NULL DEFAULT '{}',
  product_categories TEXT[] NOT NULL DEFAULT '{}',
  delivery_days INTEGER NOT NULL CHECK (delivery_days BETWEEN 1 AND 365),
  effective_start DATE NOT NULL,
  effective_end DATE,
  is_active BOOLEAN NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Only imported default quotes use these coefficients and unrounded weight.
  legacy_volumetric_factor NUMERIC(11, 4),
  legacy_same_location_multiplier NUMERIC(11, 4),
  legacy_same_initial_multiplier NUMERIC(11, 4),
  legacy_other_route_multiplier NUMERIC(11, 4),
  CHECK (effective_end IS NULL OR effective_end >= effective_start),
  CHECK (minimum_weight_kg <= maximum_weight_kg AND rounding_increment_kg <= maximum_weight_kg),
  CHECK (
    (pricing_type = 'linear' AND base_price IS NOT NULL AND price_per_kg IS NOT NULL
      AND base_price BETWEEN 0 AND 1000000 AND price_per_kg BETWEEN 0 AND 1000000)
    OR (pricing_type = 'slab' AND base_price IS NULL AND price_per_kg IS NULL)
  ),
  CHECK (shipment_type = 'INTERNATIONAL'
    OR (COALESCE(customs_processing_fee, 0) = 0 AND COALESCE(estimated_duties_and_taxes, 0) = 0)),
  CHECK (
    (rounding_increment_kg IS NOT NULL AND num_nonnulls(
      legacy_volumetric_factor, legacy_same_location_multiplier,
      legacy_same_initial_multiplier, legacy_other_route_multiplier
    ) = 0)
    OR (rounding_increment_kg IS NULL AND pricing_type = 'linear' AND shipment_type = 'DOMESTIC'
      AND legacy_volumetric_factor IS NOT NULL AND legacy_volumetric_factor >= 0
      AND legacy_same_location_multiplier IS NOT NULL AND legacy_same_location_multiplier > 0
      AND legacy_same_initial_multiplier IS NOT NULL AND legacy_same_initial_multiplier > 0
      AND legacy_other_route_multiplier IS NOT NULL AND legacy_other_route_multiplier > 0)
  )
)
  $schema$, service_id_type);
END
$migration$;

CREATE INDEX IF NOT EXISTS carrier_rate_configurations_service_idx
  ON carrier_rate_configurations (service_id, shipment_type, effective_start);

CREATE TABLE IF NOT EXISTS carrier_rate_slabs (
  rate_configuration_id UUID NOT NULL REFERENCES carrier_rate_configurations(id) ON DELETE CASCADE,
  from_kg NUMERIC(6, 3) NOT NULL CHECK (from_kg >= 0),
  to_kg NUMERIC(6, 3) NOT NULL CHECK (to_kg > from_kg AND to_kg <= 500),
  price NUMERIC(11, 4) NOT NULL CHECK (price BETWEEN 0 AND 1000000),
  PRIMARY KEY (rate_configuration_id, from_kg)
);

CREATE TABLE IF NOT EXISTS carrier_rate_history (
  rate_configuration_id UUID NOT NULL REFERENCES carrier_rate_configurations(id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision > 0),
  actor TEXT NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL,
  after JSONB NOT NULL CHECK (jsonb_typeof(after) = 'object'),
  PRIMARY KEY (rate_configuration_id, revision)
);

CREATE TABLE IF NOT EXISTS location_states (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS location_cities (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  state_id INTEGER NOT NULL REFERENCES location_states(id),
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  UNIQUE (state_id, name_key),
  UNIQUE (state_id, id)
);

CREATE TABLE IF NOT EXISTS location_post_offices (
  pincode TEXT NOT NULL CHECK (pincode ~ '^[1-9][0-9]{5}$'),
  state_id INTEGER NOT NULL REFERENCES location_states(id),
  city_id INTEGER,
  locality TEXT NOT NULL,
  locality_key TEXT NOT NULL,
  FOREIGN KEY (state_id, city_id) REFERENCES location_cities(state_id, id),
  UNIQUE NULLS NOT DISTINCT (pincode, state_id, city_id, locality_key)
);

CREATE TABLE IF NOT EXISTS location_pin_settlements (
  pincode TEXT NOT NULL CHECK (pincode ~ '^[1-9][0-9]{5}$'),
  state_id INTEGER NOT NULL,
  city_id INTEGER NOT NULL,
  PRIMARY KEY (pincode, state_id, city_id),
  FOREIGN KEY (state_id, city_id) REFERENCES location_cities(state_id, id)
);

CREATE TABLE IF NOT EXISTS location_catalog (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  digest TEXT NOT NULL,
  source TEXT NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
