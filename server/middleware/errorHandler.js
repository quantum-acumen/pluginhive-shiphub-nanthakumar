import { HttpError } from '../errors.js'
import { logger } from '../logger.js'

function isDatabaseUnavailable(error) {
  return (
    [
      'MongooseServerSelectionError',
      'MongoServerSelectionError',
      'MongoNetworkError',
      'MongoTopologyClosedError',
      'MongoPoolClearedError',
    ].includes(error.name) ||
    error.name === 'MongoServerError' ||
    (error.name === 'MongooseError' &&
      error.message.includes('buffering timed out')) ||
    ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND'].includes(error.code) ||
    (typeof error.code === 'string' &&
      (error.code.startsWith('08') ||
        ['57P01', '57P03'].includes(error.code)))
  )
}

export function errorHandler(error, _request, response, next) {
  if (response.headersSent) return next(error)

  let status = 500
  let code = 'INTERNAL_ERROR'
  let message = 'An unexpected error occurred.'
  let details

  if (error instanceof HttpError) {
    status = error.status
    code = error.code
    message = error.message
    details = error.details
  } else if (error.type === 'entity.parse.failed') {
    status = 400
    code = 'INVALID_JSON'
    message = 'Request body must contain valid JSON.'
  } else if (error.type === 'entity.too.large') {
    status = 413
    code = 'REQUEST_TOO_LARGE'
    message = 'Request body is too large.'
  } else if (error.name === 'ValidationError') {
    status = 400
    code = 'VALIDATION_ERROR'
    message = 'The submitted data is invalid.'
    details = Object.values(error.errors).map((item) => item.message)
  } else if (error.code === 11000 || error.code === '23505') {
    status = 409
    code = 'DUPLICATE_RECORD'
    message = 'A record with the same unique value already exists.'
    const fields = Object.keys(error.keyPattern ?? {})
    if (fields.length) details = [`Conflicting unique field(s): ${fields.join(', ')}.`]
  } else if (error.code === '23503') {
    status = 400
    code = 'INVALID_REFERENCE'
    message = 'The referenced record does not exist.'
  } else if (error.code === '22P02') {
    status = 400
    code = 'INVALID_ID'
    message = 'A supplied identifier is invalid.'
  } else if (isDatabaseUnavailable(error)) {
    status = 503
    code = 'DATABASE_UNAVAILABLE'
    message = 'A required database is currently unavailable.'
  }

  if (status === 500) logger.error('Request failed', { error })
  response.status(status).json({
    error: {
      code,
      message,
      ...(details ? { details } : {}),
    },
  })
}
