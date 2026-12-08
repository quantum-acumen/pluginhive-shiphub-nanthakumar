const levels = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 }
const sensitiveEnvironmentKey =
  /(SECRET|PASSWORD|TOKEN|API[_-]?KEY|ADMIN[_-]?KEY|DATABASE_URL|MONGODB_URI)/i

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
  let message = String(value)
  const environmentSecrets = Object.entries(process.env)
    .filter(([key, secret]) => sensitiveEnvironmentKey.test(key) && secret)
    .map(([, secret]) => secret)
  for (const secret of [...configuredSensitiveValues, ...environmentSecrets]) {
    if (secret) {
      message = message.split(secret).join('[REDACTED]')
    }
  }
  return message.replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
}

function sanitize(value, key = '', seen = new WeakSet()) {
  if (sensitiveEnvironmentKey.test(key)) return '[REDACTED]'
  if (value instanceof Error) {
    return { name: value.name, message: redactText(value.message) }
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

function write(level, values) {
  if (levels[level] < threshold) return
  console[level](...values.map((value) => sanitize(value)))
}

export const logger = {
  debug: (...values) => write('debug', values),
  info: (...values) => write('info', values),
  warn: (...values) => write('warn', values),
  error: (...values) => write('error', values),
}
