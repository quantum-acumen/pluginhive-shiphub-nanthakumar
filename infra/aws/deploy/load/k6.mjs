import exec from 'k6/execution'
import http from 'k6/http'
import { Counter, Rate, Trend } from 'k6/metrics'
import { labOrigin, plan } from './settings.mjs'

const failure = new Rate('endpoint_failure')
const latency = new Trend('endpoint_latency', true)
const attempts = new Counter('endpoint_attempts')
const successes = new Counter('endpoint_successes')

const failureCodes = new Set([
  'RATE_LIMITED', 'UNAUTHORIZED', 'FORBIDDEN', 'INVALID_WEBHOOK_SIGNATURE', 'INVALID_CARRIER_EVENT',
  'TRACKING_QUEUE_UNAVAILABLE', 'NO_ACTIVE_CARRIERS', 'ORDER_NOT_RATEABLE',
  'ALL_CARRIERS_UNAVAILABLE', 'RATE_CALCULATION_FAILED', 'ENDPOINT_NOT_FOUND',
])

export function loadTest(workload) {
  const profile = __ENV.SHIPHUB_LOAD_PROFILE || 'smoke'
  const origin = labOrigin(__ENV.SHIPHUB_LOAD_ORIGIN)
  const run = __ENV.SHIPHUB_LOAD_RUN
  if (!/^[a-zA-Z0-9_-]{1,60}$/.test(run ?? '')) throw new Error('Set a unique SHIPHUB_LOAD_RUN.')
  if (!__ENV.SHIPHUB_LOAD_FIXTURES) throw new Error('Set SHIPHUB_LOAD_FIXTURES to the fixture JSON path.')
  const fixture = JSON.parse(open(__ENV.SHIPHUB_LOAD_FIXTURES))
  const { target, stages, iterations } = plan(workload, profile)
  const stageByName = Object.fromEntries(stages.map((stage) => [stage.name, stage]))
  const thresholds = {
    endpoint_latency: ['p(95)<' + target.p95, 'p(99)<' + target.p99],
    endpoint_failure: ['rate<' + target.errorRate],
    endpoint_attempts: ['count==' + iterations],
    dropped_iterations: ['count==0'],
  }
  const scenarios = Object.fromEntries(stages.map(({ name, rate, duration, start }) => {
    if (stages.length > 1) {
      thresholds['endpoint_latency{scenario:' + name + '}'] = thresholds.endpoint_latency
      thresholds['endpoint_failure{scenario:' + name + '}'] = thresholds.endpoint_failure
    }
    return [name, {
      executor: 'constant-arrival-rate', rate, timeUnit: '1m', duration: duration + 's',
      startTime: start + 's', gracefulStop: '5s', preAllocatedVUs: 5, maxVUs: 10,
    }]
  }))

  function post(path, body, headers, validate) {
    const stage = exec.scenario.name
    const index = stageByName[stage].offset + exec.scenario.iterationInTest
    const correlation = 'performance-' + run + '-' + stage + '-' + index
    const response = http.post(origin + path, body, {
      headers: { 'Content-Type': 'application/json', 'X-Correlation-ID': correlation, ...headers },
      redirects: 0, timeout: '4s', tags: { name: workload },
    })
    let result
    try { result = response.json() } catch { /* A transport error or non-JSON response is classified below. */ }
    const ok = validate(response.status, result)
    const status = String(response.status)
    attempts.add(1)
    successes.add(Number(ok))
    latency.add(response.timings.duration, { correlation, outcome: ok ? 'success' : 'failure', status })
    failure.add(!ok)
    if (!ok) {
      const code = failureCodes.has(result?.error?.code) ? result.error.code :
        (response.status === 0 ? 'TRANSPORT_ERROR' : 'UNEXPECTED_RESPONSE')
      console.warn(JSON.stringify({ correlation, stage, status, code }))
    }
  }

  function scheduled() {
    // A k6 iteration can land on the stage boundary. Keep the endpoint sample count exact.
    return exec.scenario.iterationInTest < stageByName[exec.scenario.name].count
  }

  function summary(data) {
    const result = {
      workload, profile, run, stages, plannedIterations: iterations,
      durationMs: data.state.testRunDurationMs,
      metrics: data.metrics,
    }
    const output = JSON.stringify(result) + '\n'
    return __ENV.SHIPHUB_LOAD_SUMMARY ? { stdout: output, [__ENV.SHIPHUB_LOAD_SUMMARY]: output } : { stdout: output }
  }

  return {
    fixture, iterations, stages: stageByName, scheduled, post, summary,
    options: { scenarios, thresholds, summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
      systemTags: ['scenario', 'status', 'method', 'name', 'error_code', 'expected_response'] },
  }
}
