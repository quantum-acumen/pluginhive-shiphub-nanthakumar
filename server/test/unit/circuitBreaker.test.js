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

test('classifies client errors as permanent and service errors as retryable', () => {
  expect(classifyTrackingFailure({ status: 409 })).toBe('permanent')
  expect(classifyTrackingFailure({ status: 503 })).toBe('retryable')
  expect(classifyTrackingFailure(new Error('database timeout'))).toBe('retryable')
})
