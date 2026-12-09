export function createCircuitBreaker({ threshold = 3, resetAfterMs = 15000, now = Date.now, onStateChange = () => {} } = {}) {
  let failures = 0
  let openedAt = 0
  let probing = false
  let state = 'closed'
  return {
    get state() { return state },
    async execute(operation) {
      if (state === 'open') {
        if (now() - openedAt < resetAfterMs) {
          const error = new Error('Carrier circuit is open.')
          error.code = 'CARRIER_CIRCUIT_OPEN'
          error.status = 503
          throw error
        }
        if (probing) {
          const error = new Error('Carrier circuit recovery probe is in progress.')
          error.code = 'CARRIER_CIRCUIT_OPEN'
          error.status = 503
          throw error
        }
        probing = true
        state = 'half-open'
        onStateChange(state)
      }
      try {
        const result = await operation()
        failures = 0
        probing = false
        if (state !== 'closed') {
          state = 'closed'
          onStateChange(state)
        }
        return result
      } catch (error) {
        probing = false
        failures += 1
        if (state === 'half-open' || failures >= threshold) {
          state = 'open'
          openedAt = now()
          onStateChange(state)
        }
        throw error
      }
    },
  }
}
