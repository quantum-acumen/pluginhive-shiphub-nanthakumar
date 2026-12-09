import { createCircuitBreaker } from '../../services/circuitBreaker.js'
import { classifyTrackingFailure } from '../../queue/trackingFailure.js'

test('opens after repeated failures, fails fast, then closes after a healthy probe', async () => {
  let now = 1000
  const states = []
  const breaker = createCircuitBreaker({ threshold: 2, resetAfterMs: 500, now: () => now, onStateChange: (state) => states.push(state) })
  const failing = async () => { throw new Error('carrier down') }
  await expect(breaker.execute(failing)).rejects.toThrow('carrier down')
  await expect(breaker.execute(failing)).rejects.toThrow('carrier down')
  await expect(breaker.execute(async () => 'unused')).rejects.toMatchObject({ code: 'CARRIER_CIRCUIT_OPEN' })
  now += 501
  await expect(breaker.execute(async () => 'healthy')).resolves.toBe('healthy')
  expect(states).toEqual(['open', 'half-open', 'closed'])
})

test('allows only one concurrent recovery probe in half-open state', async () => {
  let now = 1000
  const breaker = createCircuitBreaker({ threshold: 1, resetAfterMs: 100, now: () => now })
  await expect(breaker.execute(async () => { throw new Error('carrier down') }))
    .rejects.toThrow('carrier down')
  now += 101

  let resolveProbe
  const firstProbe = breaker.execute(() => new Promise((resolve) => {
    resolveProbe = resolve
  }))
  expect(breaker.state).toBe('half-open')

  let secondProbeCalls = 0
  await expect(breaker.execute(async () => {
    secondProbeCalls += 1
    return 'unexpected'
  })).rejects.toMatchObject({ code: 'CARRIER_CIRCUIT_OPEN', status: 503 })

  expect(secondProbeCalls).toBe(0)
  resolveProbe('healthy')
  await expect(firstProbe).resolves.toBe('healthy')
  expect(breaker.state).toBe('closed')
})

test('ignores stale in-flight results after the circuit changes generation', async () => {
  let now = 1000
  const breaker = createCircuitBreaker({ threshold: 1, resetAfterMs: 100, now: () => now })

  let resolveStaleRequest
  const staleRequest = breaker.execute(() => new Promise((resolve) => {
    resolveStaleRequest = resolve
  }))
  await expect(breaker.execute(async () => { throw new Error('carrier down') }))
    .rejects.toThrow('carrier down')
  expect(breaker.state).toBe('open')

  now += 101
  await expect(breaker.execute(async () => { throw new Error('probe failed') }))
    .rejects.toThrow('probe failed')
  expect(breaker.state).toBe('open')

  resolveStaleRequest('stale success')
  await expect(staleRequest).resolves.toBe('stale success')
  expect(breaker.state).toBe('open')
  await expect(breaker.execute(async () => 'blocked'))
    .rejects.toMatchObject({ code: 'CARRIER_CIRCUIT_OPEN' })
})

test('classifies client errors as permanent and service errors as retryable', () => {
  expect(classifyTrackingFailure({ status: 409 })).toBe('permanent')
  expect(classifyTrackingFailure({ status: 503 })).toBe('retryable')
  expect(classifyTrackingFailure(new Error('database timeout'))).toBe('retryable')
})
