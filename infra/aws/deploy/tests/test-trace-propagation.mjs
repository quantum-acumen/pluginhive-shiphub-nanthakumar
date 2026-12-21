import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { context, ROOT_CONTEXT, trace } from '@opentelemetry/api'
import { extractTrace, injectTrace, startSpan, startTracing, stopTracing } from '../../../../observability/tracing.js'

test('manual HTTP propagation sends one traceparent across both delivery hops', async () => {
  const server = createServer((request, response) => {
    if (request.method === 'POST' && request.url === '/v1/traces') {
      request.resume()
      response.end()
      return
    }
    const traceparents = request.rawHeaders.filter((name, index) => index % 2 === 0 && name.toLowerCase() === 'traceparent')
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({
      count: traceparents.length,
      traceId: trace.getSpanContext(extractTrace(request.headers))?.traceId,
    }))
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  const origin = 'http://127.0.0.1:' + server.address().port
  const previousEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  const previousExporter = process.env.OTEL_TRACES_EXPORTER
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = origin
  delete process.env.OTEL_TRACES_EXPORTER
  try {
    await startTracing('shiphub-trace-test')
    await startSpan('carrier.webhook', async (carrier) => {
      const { traceId } = carrier.spanContext()
      const webhook = await fetch(origin + '/webhook', { headers: injectTrace({}) })
      assert.deepEqual(await webhook.json(), { count: 1, traceId })

      const queued = JSON.parse(JSON.stringify(injectTrace({})))
      await context.with(ROOT_CONTEXT, () =>
        context.with(extractTrace(queued), () => startSpan('tracking.process', async () => {
          const callback = await fetch(origin + '/internal/events/carrier', { headers: injectTrace({}) })
          assert.deepEqual(await callback.json(), { count: 1, traceId })
        })))

      const auto = await fetch(origin + '/automatically-instrumented')
      assert.deepEqual(await auto.json(), { count: 1, traceId })
    })
  } finally {
    try {
      await stopTracing()
    } finally {
      await new Promise((resolve) => server.close(resolve))
      if (previousEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previousEndpoint
      if (previousExporter === undefined) delete process.env.OTEL_TRACES_EXPORTER
      else process.env.OTEL_TRACES_EXPORTER = previousExporter
    }
  }
})
