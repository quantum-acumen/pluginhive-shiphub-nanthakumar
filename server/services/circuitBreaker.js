export function createCircuitBreaker({
  threshold = 3,
  resetAfterMs = 15000,
  now = Date.now,
  onStateChange = () => {},
  shouldCountFailure = () => true,
} = {}) {
  let failures = 0
  let openedAt = 0
  let generation = 0
  let state = 'closed'

  function transition(nextState) {
    if (state === nextState) return
    state = nextState
    generation += 1
    onStateChange(state)
  }

  function unavailableError(message = 'Carrier circuit is open.') {
    const error = new Error(message)
    error.code = 'CARRIER_CIRCUIT_OPEN'
    error.status = 503
    return error
  }

  return {
    get state() { return state },
    async execute(operation) {
      if (state === 'half-open') {
        throw unavailableError('Carrier circuit recovery probe is in progress.')
      }

      let isProbe = false
      if (state === 'open') {
        if (now() - openedAt < resetAfterMs) throw unavailableError()
        isProbe = true
        transition('half-open')
      }
      const operationGeneration = generation

      try {
        const result = await operation()
        if (generation === operationGeneration) {
          failures = 0
          if (isProbe && state === 'half-open') transition('closed')
        }
        return result
      } catch (error) {
        if (generation === operationGeneration) {
          if (!shouldCountFailure(error)) {
            failures = 0
            if (isProbe) transition('closed')
          } else if (isProbe && state === 'half-open') {
            failures = threshold
            openedAt = now()
            transition('open')
          } else if (state === 'closed') {
            failures += 1
            if (failures >= threshold) {
              openedAt = now()
              transition('open')
            }
          }
        }
        throw error
      }
    },
  }
}
