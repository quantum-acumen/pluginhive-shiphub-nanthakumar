export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

export function notFound(resource = 'Resource') {
  return new HttpError(404, 'NOT_FOUND', `${resource} not found.`)
}

export function duplicateImportRow(message = 'An order with these details has already been imported for this seller.') {
  return new HttpError(409, 'DUPLICATE_IMPORT_ROW', message)
}
