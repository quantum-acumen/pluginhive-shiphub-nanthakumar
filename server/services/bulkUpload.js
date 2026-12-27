import { HttpError } from '../errors.js'

export const maxBulkBytes = 256 * 1024
export const maxBulkRows = 250

const fields = new Set(('customerName productName productCategory productId productQuantity origin destination shipmentDate estimatedDelivery packageCount weightKg senderAddress receiverAddress dimensions customs').split(' '))
const numbers = new Set(['packageCount', 'weightKg', 'productQuantity'])
const objects = new Set(['senderAddress', 'receiverAddress', 'dimensions', 'customs'])
const invalid = (message) => new HttpError(400, 'INVALID_BULK_UPLOAD', message)

function csvRecords(text) {
  const records = []
  let record = []
  let start = 0
  let close = 0
  let escaped = false
  let state = 'plain'
  const endCell = (end) => {
    const value = state === 'closed' ? text.slice(start + 1, close) : text.slice(start, end)
    record.push(escaped ? value.replaceAll('""', '"') : value)
    start = end + 1
    escaped = false
    state = 'plain'
  }
  const endRecord = (end) => {
    endCell(end)
    if (record.some((value) => value.trim())) records.push(record)
    record = []
    if (records.length > maxBulkRows + 1) throw invalid(`Upload at most ${maxBulkRows} orders.`)
  }

  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (state === 'quoted') {
      if (char !== '"') continue
      if (text[i + 1] === '"') {
        escaped = true
        i++
      } else {
        close = i
        state = 'closed'
      }
    } else if (char === ',') endCell(i)
    else if (char === '\r' || char === '\n') {
      endRecord(i)
      if (char === '\r' && text[i + 1] === '\n') {
        i++
        start++
      }
    } else if (char === '"' && i === start && state === 'plain') state = 'quoted'
    else if (char === '"' || state === 'closed') throw invalid('CSV contains an invalid quoted field.')
  }

  if (state === 'quoted') throw invalid('CSV contains an unclosed quoted field.')
  endRecord(text.length)
  return records
}

export function parseBulkUpload(format, content) {
  if (!['csv', 'json'].includes(format) || typeof content !== 'string' || !content.trim()) {
    throw invalid('Choose a nonempty CSV or JSON file.')
  }
  if (Buffer.byteLength(content) > maxBulkBytes) throw new HttpError(413, 'BULK_UPLOAD_TOO_LARGE', 'Upload a file of 256 KiB or less.')
  const text = content.replace(/^\uFEFF/, '')
  if (format === 'csv') {
    const [header = [], ...records] = csvRecords(text)
    const columns = header.map((value) => value.trim())
    if (!records.length || columns.some((field) => !fields.has(field)) || new Set(columns).size !== columns.length) {
      throw invalid('Use the sample CSV headers and include at least one order.')
    }
    return records.map((record) => {
      if (record.length !== columns.length) return { error: 'Column count does not match the header.' }
      try {
        return { input: Object.fromEntries(columns.flatMap((field, index) => {
          const value = record[index].trim()
          return value ? [[field, numbers.has(field) ? Number(value) : objects.has(field) ? JSON.parse(value) : value]] : []
        })) }
      } catch {
        return { error: 'Address, dimensions and customs columns must contain JSON objects.' }
      }
    })
  }

  let rows
  try { rows = JSON.parse(text) } catch { throw invalid('The JSON file is invalid.') }
  if (!Array.isArray(rows) || !rows.length || rows.length > maxBulkRows) {
    throw invalid(`Upload a JSON array with 1 to ${maxBulkRows} orders.`)
  }
  return rows.map((input) => ({ input }))
}
