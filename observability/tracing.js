import { context, propagation, SpanKind, trace } from '@opentelemetry/api'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node'

let sdk

function hasTraceparent({ headers }) {
  if (typeof headers === 'string') return /(?:^|\r\n)traceparent:/i.test(headers)
  return Array.isArray(headers) && headers.some((header, index) =>
    index % 2 === 0 && typeof header === 'string' && header.toLowerCase() === 'traceparent')
}

export async function startTracing(serviceName) {
  if (process.env.OTEL_TRACES_EXPORTER === 'none') return
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  sdk = new NodeSDK({
    serviceName,
    traceExporter: endpoint ? new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, '')}/v1/traces` }) : undefined,
    instrumentations: [getNodeAutoInstrumentations({
      '@opentelemetry/instrumentation-fs': { enabled: false },
      '@opentelemetry/instrumentation-dns': { enabled: false },
      // The carrier and tracking callbacks already inject a traceparent explicitly.
      // The Mappls request URL contains the address search. Only its aggregate metrics are exported.
      '@opentelemetry/instrumentation-undici': {
        ignoreRequestHook: (request) => String(request.origin) === 'https://api.mappls.world' || hasTraceparent(request),
      },
    })],
  })
  await sdk.start()
}

export async function stopTracing() {
  await sdk?.shutdown()
}

export function currentTraceFields() {
  const span = trace.getSpan(context.active())
  const spanContext = span?.spanContext()
  return spanContext ? { traceId: spanContext.traceId, spanId: spanContext.spanId } : {}
}

export function injectTrace(carrier) {
  propagation.inject(context.active(), carrier)
  return carrier
}

export function extractTrace(carrier) {
  return propagation.extract(context.active(), carrier)
}

export function startSpan(name, callback, attributes = {}, kind = SpanKind.INTERNAL) {
  const tracer = trace.getTracer('shiphub')
  return tracer.startActiveSpan(name, { attributes, kind }, async (span) => {
    try { return await callback(span) } catch (error) {
      span.recordException(error)
      span.setStatus({ code: 2, message: error.message })
      throw error
    } finally { span.end() }
  })
}

export function httpTracingMiddleware(service) {
  return (request, response, next) => {
    const parent = propagation.extract(context.active(), request.headers)
    context.with(parent, () => {
      startSpan(`${service} ${request.method}`, async (span) => {
        span.setAttribute('http.request.method', request.method)
        span.setAttribute('url.path', request.route?.path ?? request.path.split('/').map((part) => /^[a-f\d-]{16,}$/i.test(part) ? ':id' : part).join('/'))
        const spanContext = span.spanContext()
        request.traceContext = { traceId: spanContext.traceId, spanId: spanContext.spanId }
        const completed = new Promise((resolve) => {
          const end = () => {
            response.off('finish', end)
            response.off('close', end)
            resolve(response.writableFinished)
          }
          response.once('finish', end)
          response.once('close', end)
        })
        next()
        if (await completed) span.setAttribute('http.response.status_code', response.statusCode)
        else span.setAttribute('error.type', 'client_disconnected')
        if (!response.writableFinished || response.statusCode >= 500) span.setStatus({ code: 2 })
      }, { correlationId: String(request.correlationId ?? request.get('X-Correlation-ID') ?? '').slice(0, 128) }, SpanKind.SERVER).catch(next)
    })
  }
}
