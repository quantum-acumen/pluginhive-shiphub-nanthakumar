import { readFileSync } from 'node:fs'

function requiredSecret(env, name) {
  const file = env[`${name}_FILE`]?.trim()
  let value = env[name]?.trim()
  if (file) {
    try {
      value = readFileSync(file, 'utf8').trim()
    } catch (cause) {
      throw new Error(`${name}_FILE could not be read.`, { cause })
    }
  }
  if (!value) throw new Error(`${name} is required.`)
  if (Buffer.byteLength(value) < 32) {
    throw new Error(`${name} must be at least 32 bytes.`)
  }
  return value
}

function parsePort(value) {
  const port = Number(value ?? 4010)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.')
  }
  return port
}

function parseMaximumRequestBytes(value) {
  const maximum = Number(value ?? 16384)
  if (!Number.isInteger(maximum) || maximum < 1024 || maximum > 1048576) {
    throw new Error(
      'CARRIER_MAX_REQUEST_BYTES must be an integer between 1024 and 1048576.',
    )
  }
  return maximum
}

function parseUrl(value) {
  if (!value) throw new Error('SHIPHUB_WEBHOOK_URL is required.')
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error()
  } catch {
    throw new Error('SHIPHUB_WEBHOOK_URL must be a valid HTTP or HTTPS URL.')
  }
  return value.replace(/\/+$/, '')
}

export function loadCarrierConfig(env = process.env) {
  const logLevel = env.LOG_LEVEL?.trim().toLowerCase() || 'info'
  if (!['debug', 'info', 'warn', 'error', 'silent'].includes(logLevel)) {
    throw new Error('LOG_LEVEL must be debug, info, warn, error, or silent.')
  }
  return {
    port: parsePort(env.PORT),
    host: env.HOST?.trim() || '0.0.0.0',
    logLevel,
    apiKey: requiredSecret(env, 'CARRIER_MOCK_API_KEY'),
    webhookSecret: requiredSecret(env, 'CARRIER_WEBHOOK_SECRET'),
    webhookUrl: parseUrl(env.SHIPHUB_WEBHOOK_URL),
    maximumRequestBytes: parseMaximumRequestBytes(
      env.CARRIER_MAX_REQUEST_BYTES,
    ),
  }
}
