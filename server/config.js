import { databaseAddress, runStartupMigrations } from './db/databaseAddress.js'
import { readFileSync } from 'node:fs'
import { emailPattern } from './utils/regex.js'

const logLevels = new Set(['debug', 'info', 'warn', 'error', 'silent'])
const environments = new Set(['development', 'test', 'production'])

function secret(env, name, { required = true, minimumBytes = 32 } = {}) {
  const file = env[`${name}_FILE`]?.trim()
  let value = env[name]?.trim()
  if (file) {
    try {
      value = readFileSync(file, 'utf8').trim()
    } catch (cause) {
      throw new Error(`${name}_FILE could not be read.`, { cause })
    }
  }
  if (!value && !required) return null
  if (!value) throw new Error(`${name} is required.`)
  if (Buffer.byteLength(value) < minimumBytes) {
    throw new Error(`${name} must be at least ${minimumBytes} bytes.`)
  }
  return value
}

function integer(env, name, fallback, { minimum = 1, maximum = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name] ?? String(fallback)
  const value = Number(raw)
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`)
  }
  return value
}

function url(env, name, fallback) {
  const value = env[name]?.trim() || fallback
  if (!value) throw new Error(`${name} is required.`)
  try {
    const parsed = new URL(value)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash || parsed.search) throw new Error()
  } catch {
    throw new Error(`${name} must be a valid HTTP or HTTPS URL.`)
  }
  return value.replace(/\/+$/, '')
}

function queueUrl(env, name) {
  const value = env[name]?.trim() || null
  if (!value) return null
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' || !parsed.hostname || !parsed.pathname.split('/').filter(Boolean).length) throw new Error()
  } catch {
    throw new Error(`${name} must be a valid HTTPS SQS queue URL.`)
  }
  return value
}

export function loadConfig(env = process.env, { worker = false, bulkWorker = false } = {}) {
  if (env.TRUST_PROXY_HOPS !== undefined && !/^\d+$/.test(env.TRUST_PROXY_HOPS)) {
    throw new Error('TRUST_PROXY_HOPS must be a non-negative integer.')
  }
  const nodeEnv = env.NODE_ENV?.trim() || 'development'
  if (!environments.has(nodeEnv)) {
    throw new Error('NODE_ENV must be development, test, or production.')
  }

  const logLevel = env.LOG_LEVEL?.trim().toLowerCase() ||
    (nodeEnv === 'production' ? 'info' : nodeEnv === 'test' ? 'error' : 'debug')
  if (!logLevels.has(logLevel)) {
    throw new Error(`LOG_LEVEL must be one of: ${[...logLevels].join(', ')}.`)
  }

  const userAdminApiKey = secret(env, 'USER_ADMIN_API_KEY', {
    required: nodeEnv === 'production' && !worker,
  })
  const adminEmail = env.ADMIN_EMAIL?.trim().toLowerCase() || null
  if (!worker && nodeEnv === 'production' && !adminEmail) {
    throw new Error('ADMIN_EMAIL is required.')
  }
  const host = env.HOST?.trim() || '0.0.0.0'
  const useDevAdminPassword = !worker && nodeEnv === 'development' && Boolean(env.DEV_ADMIN_PASSWORD?.trim())
  if (useDevAdminPassword && !['127.0.0.1', '::1'].includes(host)) {
    throw new Error('DEV_ADMIN_PASSWORD requires HOST to be a loopback address.')
  }
  const adminPassword = useDevAdminPassword
    ? secret(env, 'DEV_ADMIN_PASSWORD', { minimumBytes: 8 })
    : secret(env, 'ADMIN_PASSWORD', { required: nodeEnv === 'production' && !worker, minimumBytes: 12 })
  if (Boolean(adminEmail) !== Boolean(adminPassword)) {
    throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD must be configured together.')
  }
  if (adminEmail && !emailPattern.test(adminEmail)) {
    throw new Error('ADMIN_EMAIL must be a valid email address.')
  }
  const clientOrigin = worker ? null : url(env, 'CLIENT_ORIGIN', nodeEnv === 'production' ? '' : 'http://localhost:5173')
  const awsRegion = env.AWS_REGION?.trim() || env.AWS_DEFAULT_REGION?.trim() || null
  const trackingQueueUrl = queueUrl(env, 'TRACKING_QUEUE_URL')
  const trackingDlqUrl = queueUrl(env, 'TRACKING_DLQ_URL')
  if (trackingDlqUrl && trackingDlqUrl === trackingQueueUrl) {
    throw new Error('TRACKING_DLQ_URL must point to a different queue than TRACKING_QUEUE_URL.')
  }
  if (
    nodeEnv === 'production' && (!worker || bulkWorker) &&
    (!awsRegion || !trackingQueueUrl || (!worker && !trackingDlqUrl))
  ) {
    const required = worker ? 'AWS_REGION and TRACKING_QUEUE_URL' : 'AWS_REGION, TRACKING_QUEUE_URL and TRACKING_DLQ_URL'
    throw new Error(`${required} are required in production.`)
  }
  if (trackingQueueUrl && !awsRegion) {
    throw new Error('AWS_REGION is required when TRACKING_QUEUE_URL is configured.')
  }
  const internalEventSecret = secret(env, 'INTERNAL_EVENT_SECRET', { required: !worker })
  if (!worker && nodeEnv === 'production' && !env.TRACKING_SERVICE_INTERNAL_URL?.trim()) {
    throw new Error('TRACKING_SERVICE_INTERNAL_URL is required in production.')
  }

  const trustProxyHops = integer(env, 'TRUST_PROXY_HOPS', 0, { minimum: 0 })
  const hostedAuth = !worker && nodeEnv === 'production' && trustProxyHops > 0
  const redisUrl = env.REDIS_URL?.trim() || null
  const loginPrivateKey = !worker ? secret(env, 'LOGIN_PRIVATE_KEY', { required: hostedAuth }) : null
  if (hostedAuth && !redisUrl) throw new Error('REDIS_URL is required for hosted login replay protection.')

  return {
    nodeEnv,
    logLevel,
    host,
    port: integer(env, 'PORT', 4000, { maximum: 65535 }),
    internalApiHost: env.INTERNAL_API_HOST?.trim() || (nodeEnv === 'production' ? '0.0.0.0' : '127.0.0.1'),
    internalApiPort: integer(env, 'INTERNAL_API_PORT', 4007, { maximum: 65535 }),
    clientOrigin,
    trustProxyHops,
    loginPrivateKey,
    hostedAuth,
    mongodbUri: databaseAddress(env, 'MONGODB_URI'),
    databaseUrl: databaseAddress(env, 'DATABASE_URL'),
    runStartupMigrations: !worker && runStartupMigrations(env),
    jwtSecret: secret(env, 'JWT_SECRET', { required: !worker }),
    adminName: env.ADMIN_NAME?.trim() || 'ShipHub Admin',
    adminEmail,
    adminPassword,
    userAdminApiKey,
    carrierApiUrl: !worker || bulkWorker ? url(env, 'CARRIER_API_URL') : null,
    carrierMockApiKey: secret(env, 'CARRIER_MOCK_API_KEY', { required: !worker || bulkWorker }),
    carrierWebhookSecret: secret(env, 'CARRIER_WEBHOOK_SECRET', { required: !worker }),
    awsRegion,
    trackingQueueUrl,
    trackingDlqUrl,
    internalEventSecret,
    trackingServiceInternalUrl: env.TRACKING_SERVICE_INTERNAL_URL?.trim()
      ? url(env, 'TRACKING_SERVICE_INTERNAL_URL')
      : null,
    redisUrl,
    mappls: {
      key: worker ? null : env.MAPPLS_WORLD_API_KEY?.trim() || null,
      monthlyLimit: integer(env, 'MAPPLS_MONTHLY_LIMIT', 45000, { maximum: 45000 }),
      timeoutMs: integer(env, 'MAPPLS_TIMEOUT_MS', 2500, { maximum: 5000 }),
    },
    openSearchUrl: env.OPENSEARCH_URL?.trim() ? url(env, 'OPENSEARCH_URL') : null,
    searchIndexDelayMs: integer(env, 'SEARCH_INDEX_DELAY_MS', 0, { minimum: 0, maximum: 60000 }),
    trackingVisibilityTimeoutSeconds: integer(env, 'TRACKING_VISIBILITY_TIMEOUT_SECONDS', 60, { maximum: 43200 }),
    projectionDelayMs: integer(env, 'PROJECTION_DELAY_MS', 0, { minimum: 0, maximum: 60000 }),
    carrierTimeoutMs: integer(env, 'CARRIER_TIMEOUT_MS', 3000, {
      maximum: 120000,
    }),
    mongoServerSelectionTimeoutMs: integer(
      env,
      'MONGO_SERVER_SELECTION_TIMEOUT_MS',
      5000,
      { maximum: 120000 },
    ),
    postgresConnectionTimeoutMs: integer(
      env,
      'POSTGRES_CONNECTION_TIMEOUT_MS',
      5000,
      { maximum: 120000 },
    ),
    postgresPoolMax: integer(env, 'POSTGRES_POOL_MAX', 10, { maximum: 100 }),
    databaseConnectAttempts: integer(env, 'DATABASE_CONNECT_ATTEMPTS', 12, {
      maximum: 100,
    }),
    databaseRetryDelayMs: integer(env, 'DATABASE_RETRY_DELAY_MS', 1500, {
      maximum: 120000,
    }),
  }
}
