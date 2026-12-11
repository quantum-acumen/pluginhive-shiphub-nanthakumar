import { currentTraceFields } from './tracing.js'

const levels = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 }

export function createStructuredLogger(service, threshold = process.env.LOG_LEVEL ?? 'info') {
  const emit = (level, message, fields = {}) => {
    if ((levels[level] ?? levels.info) < (levels[threshold] ?? levels.info)) return
    const safeFields = { ...fields }
    for (const key of Object.keys(safeFields)) {
      if (/(secret|password|token|authorization|api[_-]?key|body)/i.test(key)) safeFields[key] = '[REDACTED]'
    }
    const error = safeFields.error
    if (error instanceof Error) safeFields.error = { name: error.name, message: error.message }
    process[level === 'error' ? 'stderr' : 'stdout'].write(`${JSON.stringify({
      timestamp: new Date().toISOString(), level, service, message, ...currentTraceFields(), ...safeFields,
    })}\n`)
  }
  return Object.fromEntries(['debug', 'info', 'warn', 'error'].map((level) => [
    level,
    (message, fields = {}) => emit(level, message, fields),
  ]))
}
