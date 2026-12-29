import { createServer } from 'node:http'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { renderMetrics } from '../observability/metrics.js'

export async function startWorkerMetrics({ service }) {
  if (!process.env.WORKER_METRICS_PORT) return
  const port = Number(process.env.WORKER_METRICS_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WORKER_METRICS_PORT must be a valid port.')
  const loop = monitorEventLoopDelay({ resolution: 20 })
  loop.enable()
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/health/live') {
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok"}')
    }
    if (request.method !== 'GET' || request.url !== '/metrics') return response.writeHead(404).end()
    const { user, system } = process.cpuUsage()
    const samples = renderMetrics(service) +
      `shiphub_worker_event_loop_delay_p95_seconds ${loop.percentile(95) / 1e9}\n` +
      `shiphub_worker_rss_bytes ${process.memoryUsage.rss()}\n` +
      `shiphub_worker_cpu_seconds_total ${(user + system) / 1e6}\n`
    loop.reset()
    response.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }).end(samples)
  })
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, process.env.WORKER_METRICS_HOST || '127.0.0.1', resolve)
    })
  } catch (error) {
    loop.disable()
    throw error
  }
  return () => {
    loop.disable()
    return new Promise((resolve) => server.close(resolve))
  }
}
