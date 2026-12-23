const minute = 60
const workloads = {
  rates: {
    expectedPerMinute: 360, p95: 300, p99: 600, errorRate: 0.01,
    stress: [360, 720, 1080], spike: 1080,
  },
  webhook: {
    expectedPerMinute: 60, p95: 200, p99: 400, errorRate: 0.01,
    stress: [60, 120, 180], spike: 180,
  },
}

export function plan(workload, profile) {
  const target = workloads[workload]
  if (!target) throw new Error('Choose rates or webhook.')
  const peak = target.expectedPerMinute
  const profiles = {
    smoke: [['smoke', 12, 15]],
    load: [['expected', peak, 180]],
    stress: target.stress.map((rate, i) => ['step_' + (i + 1), rate, minute]),
    spike: [['before', peak, 15], ['burst', target.spike, 30], ['recovery', peak, 15]],
  }
  if (!Object.hasOwn(profiles, profile)) throw new Error('Choose smoke, load, stress, or spike.')
  let offset = 0
  let start = 0
  const stages = profiles[profile].map(([name, rate, duration]) => {
    const count = Math.ceil(rate * duration / minute)
    const stage = { name, rate, duration, offset, start, count }
    offset += count
    start += duration + (profile === 'stress' ? 10 : 0)
    return stage
  })
  return { target, stages, iterations: offset }
}

export const dimensions = { lengthCm: 30, widthCm: 20, heightCm: 10 }

export function labOrigin(value) {
  // Exact origins keep credentials on the selected lab. Redirects are disabled by both clients.
  const match = /^(https?):\/\/(localhost|127\.0\.0\.1|api|api\.shiphub-day41\.internal|[a-z0-9][a-z0-9.-]+)(?::([1-9]\d{0,4}))?\/?$/.exec(value ?? '')
  if (!match || (match[1] === 'http' && !['localhost', '127.0.0.1', 'api', 'api.shiphub-day41.internal'].includes(match[2]))) {
    throw new Error('Set SHIPHUB_LOAD_ORIGIN to the isolated ShipHub lab origin.')
  }
  return value.replace(/\/$/, '')
}
