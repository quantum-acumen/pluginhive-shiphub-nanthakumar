import { context, propagation, trace } from '@opentelemetry/api'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node'

let sdk

export async function startTracing(serviceName) {
  if (process.env.OTEL_TRACES_EXPORTER === 'none') return
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  sdk = new NodeSDK({
    serviceName,
    traceExporter: endpoint ? new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, '')}/v1/traces` }) : undefined,
    instrumentations: [getNodeAutoInstrumentations({
      '@opentelemetry/instrumentation-fs': { enabled: false },
      '@opentelemetry/instrumentation-dns': { enabled: false },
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

export function startSpan(name, callback, attributes = {}) {
  const tracer = trace.getTracer('shiphub')
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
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
        next()
        await new Promise((resolve) => response.once('finish', resolve))
        span.setAttribute('http.response.status_code', response.statusCode)
        if (response.statusCode >= 500) span.setStatus({ code: 2 })
      }).catch(next)
    })
  }
}
