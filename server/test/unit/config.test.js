import { loadConfig } from '../../config.js'
import { databaseAddress } from '../../db/databaseAddress.js'
import pg from 'pg'
import { loadCarrierConfig } from '../../../carrier-mock/config.js'
import { configureLogger, logger } from '../../logger.js'
import { randomUUID } from 'node:crypto'
import { unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const requiredEnvironment = {
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://localhost:27017/shiphub_test',
  DATABASE_URL: 'postgresql://localhost:5432/shiphub_test',
  JWT_SECRET: 'j'.repeat(32),
  ADMIN_EMAIL: 'admin@example.test',
  ADMIN_PASSWORD: 'admin-password-for-tests',
  CARRIER_API_URL: 'http://localhost:4010',
  CARRIER_MOCK_API_KEY: 'k'.repeat(32),
  CARRIER_WEBHOOK_SECRET: 'w'.repeat(32),
  INTERNAL_EVENT_SECRET: 'i'.repeat(32),
}

test('loads environment-specific defaults without exposing credentials', () => {
  const config = loadConfig(requiredEnvironment)

  expect(config).toMatchObject({
    nodeEnv: 'test',
    logLevel: 'error',
    host: '0.0.0.0',
    port: 4000,
    internalApiHost: '127.0.0.1',
    internalApiPort: 4007,
    clientOrigin: 'http://localhost:5173',
    trustProxyHops: 0,
    carrierTimeoutMs: 3000,
    databaseConnectAttempts: 12,
  })
  expect(config.jwtSecret).toBe('j'.repeat(32))
})

test('accepts an exact proxy hop count and rejects a boolean setting', () => {
  expect(loadConfig({ ...requiredEnvironment, TRUST_PROXY_HOPS: '1' }).trustProxyHops).toBe(1)
  expect(loadConfig({ ...requiredEnvironment, TRUST_PROXY_HOPS: '2' }).trustProxyHops).toBe(2)
  expect(() => loadConfig({ ...requiredEnvironment, TRUST_PROXY_HOPS: 'true' })).toThrow('TRUST_PROXY_HOPS')
  expect(() => loadConfig({ ...requiredEnvironment, TRUST_PROXY_HOPS: '' })).toThrow('TRUST_PROXY_HOPS')
})

test('loads the private Tracking Service URL for signed document requests', () => {
  const config = loadConfig({
    ...requiredEnvironment,
    TRACKING_SERVICE_INTERNAL_URL: 'http://tracking-service:4008',
  })
  expect(config.trackingServiceInternalUrl).toBe('http://tracking-service:4008')
})

test('requires a strong JWT secret and required carrier settings', () => {
  expect(() =>
    loadConfig({ ...requiredEnvironment, JWT_SECRET: 'short' }),
  ).toThrow('JWT_SECRET must be at least 32 bytes.')
  expect(() =>
    loadConfig({ ...requiredEnvironment, CARRIER_WEBHOOK_SECRET: '' }),
  ).toThrow('CARRIER_WEBHOOK_SECRET is required.')
})

test('requires an admin API key and explicit client origin in production', () => {
  const production = { ...requiredEnvironment, NODE_ENV: 'production' }
  expect(() => loadConfig(production)).toThrow('USER_ADMIN_API_KEY is required.')
  expect(() =>
    loadConfig({
      ...production,
      USER_ADMIN_API_KEY: 'a'.repeat(32),
    }),
  ).toThrow('CLIENT_ORIGIN is required.')
})

test('starts a hosted bulk worker without dashboard administrator credentials', () => {
  const worker = loadConfig({
    ...requiredEnvironment,
    ADMIN_EMAIL: undefined,
    ADMIN_PASSWORD: undefined,
    JWT_SECRET: undefined,
    NODE_ENV: 'production',
    MONGODB_URI: 'mongodb+srv://mongo.example.test/shiphub',
    DATABASE_URL: 'postgresql://postgres.example.test/shiphub?sslmode=verify-full',
    AWS_REGION: 'us-east-1',
    TRACKING_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123456789012/shiphub-tracking-events',
  }, { worker: true, bulkWorker: true })
  expect(worker).toMatchObject({ adminEmail: null, adminPassword: null, jwtSecret: null, runStartupMigrations: false })
})

test('allows the development admin override only on a loopback listener', () => {
  const development = { ...requiredEnvironment, NODE_ENV: 'development', DEV_ADMIN_PASSWORD: 'dev-only' }
  expect(loadConfig({ ...development, HOST: '127.0.0.1' }).adminPassword).toBe('dev-only')
  expect(() => loadConfig(development)).toThrow('DEV_ADMIN_PASSWORD requires HOST to be a loopback address.')
  expect(loadConfig({ ...development, NODE_ENV: 'test' }).adminPassword).toBe(requiredEnvironment.ADMIN_PASSWORD)
})

test('requires a valid bootstrap admin email and password in production', () => {
  const production = {
    ...requiredEnvironment,
    NODE_ENV: 'production',
    MONGODB_URI: 'mongodb+srv://mongo.example.test/shiphub',
    DATABASE_URL: 'postgresql://postgres.example.test/shiphub?sslmode=verify-full',
    USER_ADMIN_API_KEY: 'a'.repeat(32),
    CLIENT_ORIGIN: 'https://shiphub.example',
    AWS_REGION: 'us-east-1',
    TRACKING_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123456789012/shiphub-tracking-events',
    TRACKING_DLQ_URL: 'https://sqs.us-east-1.amazonaws.com/123456789012/shiphub-tracking-events-dlq',
    TRACKING_SERVICE_INTERNAL_URL: 'http://tracking-service:4008',
    INTERNAL_EVENT_SECRET: 'i'.repeat(32),
  }
  expect(() =>
    loadConfig({
      ...production,
      ADMIN_EMAIL: '',
    }),
  ).toThrow('ADMIN_EMAIL is required.')
  expect(() =>
    loadConfig({
      ...production,
      ADMIN_PASSWORD: 'short',
    }),
  ).toThrow('ADMIN_PASSWORD must be at least 12 bytes.')
  expect(() =>
    loadConfig({
      ...production,
      ADMIN_EMAIL: 'not-an-email',
    }),
  ).toThrow('ADMIN_EMAIL must be a valid email address.')
  expect(
    loadConfig({
      ...production,
      ADMIN_EMAIL: 'ADMIN@EXAMPLE.TEST',
    }),
  ).toMatchObject({
    adminEmail: 'admin@example.test',
    adminName: 'ShipHub Admin',
  })
  const hosted = { ...production, TRUST_PROXY_HOPS: '2' }
  expect(() => loadConfig(hosted)).toThrow('LOGIN_PRIVATE_KEY is required.')
  expect(() => loadConfig({ ...hosted, LOGIN_PRIVATE_KEY: 'fixture-key-material'.repeat(2) }))
    .toThrow('REDIS_URL is required for hosted login replay protection.')
})

test.each(['DATABASE_URL', 'TRACKING_DATABASE_URL'])('%s requires verified PostgreSQL TLS in production', (name) => {
  const address = 'postgresql://postgres.example.test/shiphub'
  for (const query of ['', '?sslmode=disable', '?sslmode=require', '?sslmode=no-verify', '?sslmode=verify-full&sslmode=disable']) {
    expect(() => databaseAddress({ NODE_ENV: 'production', [name]: address + query }, name))
      .toThrow(`${name} must use PostgreSQL TLS`)
  }
  const verified = address + '?sslmode=verify-full'
  expect(() => databaseAddress({ NODE_ENV: 'production', NODE_TLS_REJECT_UNAUTHORIZED: '0', [name]: verified }, name))
    .toThrow('certificate and hostname verification')
  const connectionString = databaseAddress({ NODE_ENV: 'production', [name]: verified }, name)
  expect(new pg.Client({ connectionString }).ssl).toEqual({})
  expect(databaseAddress({ NODE_ENV: 'development', [name]: address }, name)).toBe(address)
})

test('loads secrets from mounted secret files', () => {
  const file = path.join(tmpdir(), `shiphub-jwt-${randomUUID()}`)
  const mountedSecret = 'mounted-jwt-secret'.repeat(2)
  writeFileSync(file, mountedSecret)
  try {
    const config = loadConfig({
      ...requiredEnvironment,
      JWT_SECRET: '',
      JWT_SECRET_FILE: file,
    })
    expect(config.jwtSecret).toBe(mountedSecret)
  } finally {
    unlinkSync(file)
  }
})

test('rejects invalid ports and logging levels', () => {
  expect(() => loadConfig({ ...requiredEnvironment, PORT: '0' })).toThrow(
    'PORT must be an integer between 1 and 65535.',
  )
  expect(() =>
    loadConfig({ ...requiredEnvironment, LOG_LEVEL: 'verbose' }),
  ).toThrow('LOG_LEVEL must be one of: debug, info, warn, error, silent.')
})

test('loads mock-carrier runtime settings and rejects invalid request limits', () => {
  const carrierConfig = loadCarrierConfig({
    PORT: '4010',
    CARRIER_MOCK_API_KEY: 'k'.repeat(32),
    CARRIER_WEBHOOK_SECRET: 'w'.repeat(32),
    SHIPHUB_WEBHOOK_URL: 'http://localhost:4000/api/v1/webhooks/carriers',
  })

  expect(carrierConfig).toMatchObject({
    port: 4010,
    host: '0.0.0.0',
    maximumRequestBytes: 16384,
  })
  expect(() =>
    loadCarrierConfig({
      PORT: '4010',
      CARRIER_MOCK_API_KEY: 'k'.repeat(32),
      CARRIER_WEBHOOK_SECRET: 'w'.repeat(32),
      SHIPHUB_WEBHOOK_URL: 'http://localhost:4000/webhooks',
      CARRIER_MAX_REQUEST_BYTES: '0',
    }),
  ).toThrow('CARRIER_MAX_REQUEST_BYTES must be an integer between 1024 and 1048576.')
})

test('redacts configured secrets and bearer tokens from server logs', () => {
  const previousKey = process.env.USER_ADMIN_API_KEY
  const adminKey = 'test-secret-admin-key'
  process.env.USER_ADMIN_API_KEY = adminKey
  const originalError = console.error
  const output = []
  console.error = (...values) => output.push(JSON.stringify(values))
  try {
    configureLogger('error')
    logger.error(
      'Request failed',
      new Error(`Database rejected ${adminKey}`),
      { USER_ADMIN_API_KEY: adminKey, authorization: `Bearer ${adminKey}` },
    )
    expect(output.join('')).not.toContain(adminKey)
    expect(output.join('')).toContain('[REDACTED]')
  } finally {
    console.error = originalError
    if (previousKey === undefined) delete process.env.USER_ADMIN_API_KEY
    else process.env.USER_ADMIN_API_KEY = previousKey
    configureLogger('info')
  }
})

test('redacts secrets loaded from mounted files even when absent from the environment', () => {
  const mountedSecret = 'mounted-secret-not-in-process-environment'
  const originalError = console.error
  const output = []
  console.error = (...values) => output.push(JSON.stringify(values))
  try {
    configureLogger('error', [mountedSecret])
    logger.error(`Unexpected error containing ${mountedSecret}`)
    expect(output.join('')).not.toContain(mountedSecret)
    expect(output.join('')).toContain('[REDACTED]')
  } finally {
    console.error = originalError
    configureLogger('info')
  }
})
