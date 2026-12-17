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

DO $migration$
DECLARE seller_id_type TEXT;
DECLARE carrier_id_type TEXT;
BEGIN
  SELECT format_type(atttypid, atttypmod) INTO seller_id_type
  FROM pg_attribute WHERE attrelid = 'sellers'::regclass AND attname = 'id';
  SELECT format_type(atttypid, atttypmod) INTO carrier_id_type
  FROM pg_attribute WHERE attrelid = 'carriers'::regclass AND attname = 'id';

  EXECUTE format($schema$
    CREATE TABLE IF NOT EXISTS rate_configurations (
      id UUID PRIMARY KEY,
      carrier_id %s NOT NULL REFERENCES carriers(id) ON DELETE CASCADE,
      seller_id %s REFERENCES sellers(id) ON DELETE CASCADE,
      service VARCHAR(120) NOT NULL CHECK (length(trim(service)) > 0),
      service_key VARCHAR(120) GENERATED ALWAYS AS (lower(trim(service))) STORED,
      currency VARCHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
      markup_type VARCHAR(10) NOT NULL CHECK (markup_type IN ('fixed', 'percentage')),
      markup NUMERIC(10, 2) NOT NULL CHECK (markup BETWEEN 0 AND 1000000),
      shipping_charge NUMERIC(10, 2) NOT NULL CHECK (shipping_charge BETWEEN 0 AND 1000000),
      surcharge NUMERIC(10, 2) NOT NULL CHECK (surcharge BETWEEN 0 AND 1000000),
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK (markup_type <> 'percentage' OR markup <= 1000)
    )
  $schema$, carrier_id_type, seller_id_type);
END
$migration$;

CREATE UNIQUE INDEX IF NOT EXISTS rate_configuration_default_scope_idx
  ON rate_configurations(carrier_id, service_key, currency) WHERE seller_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS rate_configuration_seller_scope_idx
  ON rate_configurations(carrier_id, seller_id, service_key, currency) WHERE seller_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS rate_configuration_active_scope_idx
  ON rate_configurations(carrier_id, seller_id) WHERE is_active;

CREATE TABLE IF NOT EXISTS rate_configuration_history (
  configuration_id UUID NOT NULL,
  revision INTEGER NOT NULL,
  actor TEXT NOT NULL,
  before_change JSONB,
  after_change JSONB NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (configuration_id, revision)
);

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
