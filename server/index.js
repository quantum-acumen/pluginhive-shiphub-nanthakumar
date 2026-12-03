import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const serverDirectory = path.dirname(fileURLToPath(import.meta.url))
const projectDirectory = path.resolve(serverDirectory, '..')
const clientBuildDirectory = path.join(projectDirectory, 'client', 'dist')
const allowedOrigin = process.env.CLIENT_ORIGIN ?? 'http://localhost:5173'
const port = Number(process.env.PORT ?? 3000)
const host = process.env.HOST ?? '0.0.0.0'
const bodyLimitBytes = 1024 * 1024

const orders = [
  {
    id: 'shp-1001',
    orderNumber: 'SH-2026-001',
    customerName: 'Northstar Outfitters',
    origin: 'Seattle, WA',
    destination: 'Portland, OR',
    status: 'In Transit',
    shipmentDate: '2026-11-28',
    estimatedDelivery: '2026-12-04',
    packageCount: 4,
    weightKg: 28.5,
    createdAt: '2026-11-27T16:20:00.000Z',
  },
  {
    id: 'shp-1002',
    orderNumber: 'SH-2026-002',
    customerName: 'Bloom & Branch',
    origin: 'San Francisco, CA',
    destination: 'Sacramento, CA',
    status: 'Pending',
    shipmentDate: '2026-12-05',
    estimatedDelivery: '2026-12-07',
    packageCount: 2,
    weightKg: 11,
    createdAt: '2026-12-01T10:15:00.000Z',
  },
  {
    id: 'shp-1003',
    orderNumber: 'SH-2026-003',
    customerName: 'Metro Office Supply',
    origin: 'Denver, CO',
    destination: 'Phoenix, AZ',
    status: 'Delivered',
    shipmentDate: '2026-11-20',
    estimatedDelivery: '2026-11-24',
    packageCount: 8,
    weightKg: 64.2,
    createdAt: '2026-11-19T08:45:00.000Z',
  },
]

let nextOrderNumber = orders.length + 1

class HttpError extends Error {
  constructor(status, message, details) {
    super(message)
    this.status = status
    this.details = details
  }
}

function sendJson(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(data))
}

async function readJsonBody(request) {
  const chunks = []
  let size = 0

  for await (const chunk of request) {
    size += chunk.length
    if (size > bodyLimitBytes) {
      throw new HttpError(413, 'Request body is too large.')
    }
    chunks.push(chunk)
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'Request body must contain valid JSON.')
  }
}

function isValidDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false
  }

  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value
}

function validateOrderInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'Request body must be a JSON object.')
  }

  const errors = []
  const stringFields = ['customerName', 'origin', 'destination']
  for (const field of stringFields) {
    if (typeof input[field] !== 'string' || input[field].trim().length === 0) {
      errors.push(`${field} is required and must be a non-empty string.`)
    } else if (input[field].trim().length > 120) {
      errors.push(`${field} must be 120 characters or fewer.`)
    }
  }

  for (const field of ['shipmentDate', 'estimatedDelivery']) {
    if (!isValidDate(input[field])) {
      errors.push(`${field} must be a valid date in YYYY-MM-DD format.`)
    }
  }

  if (!Number.isInteger(input.packageCount) || input.packageCount < 1) {
    errors.push('packageCount must be a positive integer.')
  }

  if (
    typeof input.weightKg !== 'number' ||
    !Number.isFinite(input.weightKg) ||
    input.weightKg <= 0
  ) {
    errors.push('weightKg must be a positive number.')
  }

  if (
    isValidDate(input.shipmentDate) &&
    isValidDate(input.estimatedDelivery) &&
    input.estimatedDelivery < input.shipmentDate
  ) {
    errors.push('estimatedDelivery cannot be before shipmentDate.')
  }

  if (errors.length > 0) {
    throw new HttpError(400, 'Order details are invalid.', errors)
  }

  return {
    customerName: input.customerName.trim(),
    origin: input.origin.trim(),
    destination: input.destination.trim(),
    shipmentDate: input.shipmentDate,
    estimatedDelivery: input.estimatedDelivery,
    packageCount: input.packageCount,
    weightKg: input.weightKg,
  }
}

function createOrder(input) {
  const validated = validateOrderInput(input)
  const sequence = String(nextOrderNumber++).padStart(3, '0')
  const order = {
    id: `shp-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
    orderNumber: `SH-${new Date().getUTCFullYear()}-${sequence}`,
    ...validated,
    status: 'Pending',
    createdAt: new Date().toISOString(),
  }
  orders.unshift(order)
  return order
}

function contentTypeFor(filePath) {
  const extension = path.extname(filePath).toLowerCase()
  return {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.ico': 'image/x-icon',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
  }[extension] ?? 'application/octet-stream'
}

async function serveClient(request, response, pathname) {
  let requestedPath
  try {
    requestedPath = decodeURIComponent(pathname)
  } catch {
    throw new HttpError(400, 'URL path is invalid.')
  }

  const resolvedPath = path.resolve(clientBuildDirectory, `.${requestedPath}`)
  if (
    resolvedPath !== clientBuildDirectory &&
    !resolvedPath.startsWith(`${clientBuildDirectory}${path.sep}`)
  ) {
    throw new HttpError(404, 'Not found.')
  }

  let filePath = resolvedPath
  try {
    const fileInfo = await stat(filePath)
    if (fileInfo.isDirectory()) filePath = path.join(filePath, 'index.html')
    const content = await readFile(filePath)
    response.writeHead(200, { 'Content-Type': contentTypeFor(filePath) })
    response.end(content)
    return
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
  }

  if (request.headers.accept?.includes('text/html')) {
    try {
      const content = await readFile(path.join(clientBuildDirectory, 'index.html'))
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(content)
      return
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  throw new HttpError(404, 'Not found.')
}

async function handleRequest(request, response) {
  const requestUrl = new URL(request.url ?? '/', 'http://localhost')
  const { pathname } = requestUrl

  response.setHeader('Access-Control-Allow-Origin', allowedOrigin)
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  response.setHeader('Vary', 'Origin')

  if (request.method === 'OPTIONS') {
    response.writeHead(204)
    response.end()
    return
  }

  if (pathname === '/orders') {
    if (request.method === 'GET') {
      sendJson(response, 200, orders)
      return
    }
    if (request.method === 'POST') {
      const body = await readJsonBody(request)
      const order = createOrder(body)
      sendJson(response, 201, order)
      return
    }
    response.setHeader('Allow', 'GET, POST, OPTIONS')
    sendJson(response, 405, { error: 'Method not allowed.' })
    return
  }

  const orderMatch = pathname.match(/^\/orders\/([^/]+)$/)
  if (orderMatch) {
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET, OPTIONS')
      sendJson(response, 405, { error: 'Method not allowed.' })
      return
    }
    const id = decodeURIComponent(orderMatch[1])
    const order = orders.find((candidate) => candidate.id === id)
    if (!order) {
      sendJson(response, 404, { error: 'Order not found.' })
      return
    }
    sendJson(response, 200, order)
    return
  }

  if (pathname.startsWith('/api/')) {
    sendJson(response, 404, { error: 'API endpoint not found.' })
    return
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    sendJson(response, 404, { error: 'Not found.' })
    return
  }

  await serveClient(request, response, pathname)
}

export function createAppServer() {
  return createServer((request, response) => {
    const startedAt = Date.now()
    response.on('finish', () => {
      console.info(
        `${request.method} ${request.url} ${response.statusCode} ${Date.now() - startedAt}ms`,
      )
    })

    handleRequest(request, response).catch((error) => {
      if (error instanceof HttpError) {
        sendJson(response, error.status, {
          error: error.message,
          ...(error.details ? { details: error.details } : {}),
        })
        return
      }

      console.error('Request failed:', error)
      if (!response.headersSent) {
        sendJson(response, 500, { error: 'Internal server error.' })
      } else {
        response.destroy(error)
      }
    })
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createAppServer()
  server.listen(port, host, () => {
    console.info(`ShipHub API listening at http://${host}:${port}`)
  })
}
