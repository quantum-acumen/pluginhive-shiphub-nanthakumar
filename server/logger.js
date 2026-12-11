import { currentTraceFields } from '../observability/tracing.js'

const levels = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 }
const sensitiveEnvironmentKey =
  /(SECRET|PASSWORD|TOKEN|API_KEY|DATABASE_URL|MONGODB_URI)/i
const serviceName = 'order-service'

let threshold = levels[process.env.LOG_LEVEL] ?? levels.info
let configuredSensitiveValues = []

export function configureLogger(level, sensitiveValues = []) {
  if (!Object.hasOwn(levels, level)) {
    throw new Error('Logger received an unsupported log level.')
  }
  threshold = levels[level]
  configuredSensitiveValues = sensitiveValues.filter(
    (value) => typeof value === 'string' && value.length > 0,
  )
}

function redactText(value) {
  let result = String(value)
  const environmentSecrets = Object.entries(process.env)
    .filter(([key, secret]) => sensitiveEnvironmentKey.test(key) && secret)
    .map(([, secret]) => secret)
  for (const secret of [...configuredSensitiveValues, ...environmentSecrets]) {
    if (secret) {
      result = result.split(secret).join('[REDACTED]')
    }
  }
  return result
    .replace(/(Bearer\s+)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(
      /((?:postgres(?:ql)?|mongodb(?:\+srv)?):\/\/[^:/\s]+:)[^@\s]+@/gi,
      '$1[REDACTED]@',
    )
}

function sanitize(value, key, seen = new WeakSet()) {
  if (/(SECRET|PASSWORD|TOKEN|API_KEY|DATABASE_URL|MONGODB_URI)/i.test(key ?? '')) {
    return '[REDACTED]'
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message),
      ...(value.stack ? { stack: redactText(value.stack) } : {}),
    }
  }
  if (typeof value === 'string') return redactText(value)
  if (value === null || typeof value !== 'object') return value
  if (Buffer.isBuffer(value)) return '[BUFFER]'
  if (seen.has(value)) return '[CIRCULAR]'
  seen.add(value)
  if (Array.isArray(value)) return value.map((item) => sanitize(item, '', seen))
  return Object.fromEntries(
    Object.entries(value).map(([field, item]) => [
      field,
      sanitize(item, field, seen),
    ]),
  )
}

function write(level, args) {
  if (levels[level] < threshold) return
  const sanitized = args.map((value) => sanitize(value, ''))
  const message = typeof sanitized[0] === 'string' ? sanitized.shift() : 'Application event'
  const fields = {}
  for (const value of sanitized) {
    if (value instanceof Error) fields.error = value
    else if (value && typeof value === 'object' && !Array.isArray(value)) Object.assign(fields, value)
    else fields.details = [...(fields.details ?? []), value]
  }
  const traceSpan = currentTraceFields()
  console[level](JSON.stringify({ timestamp: new Date().toISOString(), level, service: serviceName, message, ...traceSpan, ...fields }))
}

export const logger = {
  debug: (...args) => write('debug', args),
  info: (...args) => write('info', args),
  warn: (...args) => write('warn', args),
  error: (...args) => write('error', args),
}
