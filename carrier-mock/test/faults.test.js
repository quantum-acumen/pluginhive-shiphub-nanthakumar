import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import { createFaultRegistry, normalizeRule } from '../faults.js'

describe('normalizeRule', () => {
  it('applies defaults', () => {
    assert.deepEqual(normalizeRule({ mode: 'unavailable' }), {
      endpoint: '*',
      mode: 'unavailable',
      retryAfterSeconds: 30,
      probability: 1,
      ttlSeconds: 3600,
    })
  })

  it('rejects unknown fields, bad modes and out-of-range values', () => {
    const bad = [
      [{ mode: 'explode' }, /mode must be one of/],
      [{ mode: 'error', status: 418 }, /status must be one of/],
      [{ mode: 'slow', delayMs: 30_001 }, /delayMs must be an integer between 1 and 30000/],
      [{ mode: 'slow', delayMs: 1.5 }, /delayMs/],
      [{ mode: 'timeout', delayMs: 60_001 }, /delayMs must be an integer between 1 and 60000/],
      [{ mode: 'unavailable', probability: 0 }, /probability/],
      [{ mode: 'unavailable', probability: 1.1 }, /probability/],
      [{ mode: 'unavailable', probability: '1' }, /probability/],
      [{ mode: 'unavailable', times: 0 }, /times/],
      [{ mode: 'unavailable', ttlSeconds: 86_401 }, /ttlSeconds/],
      [{ mode: 'unavailable', carrierCode: 'invalid carrier' }, /carrierCode/],
      [{ mode: 'unavailable', endpoint: 'health' }, /endpoint/],
      [{ mode: 'unavailable', __proto__x: 1, extra: 1 }, /extra is not a supported field/],
      [{ mode: 'unavailable', delayMs: 5 }, /delayMs is only valid/],
      [{ mode: 'slow', status: 500 }, /status is only valid/],
      [{ mode: 'slow', retryAfterSeconds: 5 }, /retryAfterSeconds is only valid/],
    ]
    for (const [input, pattern] of bad) {
      assert.throws(
        () => normalizeRule(input),
        (error) =>
          error.status === 400 &&
          error.code === 'INVALID_FAULT_RULE' &&
          error.details.some((detail) => pattern.test(detail)),
        JSON.stringify(input),
      )
    }
    for (const input of [null, [], 'x', 5]) {
      assert.throws(() => normalizeRule(input), { status: 400 })
    }
  })
})

describe('createFaultRegistry', () => {
  it('matches by endpoint and carrier scope', () => {
    const registry = createFaultRegistry()
    registry.add({ mode: 'unavailable', endpoint: 'labels' })
    registry.add({ mode: 'error', carrierCode: 'swiftship' })
    assert.equal(registry.match({ endpoint: 'rates' }), undefined)
    assert.equal(registry.match({ endpoint: 'labels' }).mode, 'unavailable')
    assert.equal(registry.match({ endpoint: 'rates', carrierCode: 'parcelpost' }), undefined)
    assert.equal(registry.match({ endpoint: 'events', carrierCode: 'swiftship' }).mode, 'error')
  })

  it('stops matching after `times` and counts triggers', () => {
    const registry = createFaultRegistry()
    registry.add({ mode: 'unavailable', times: 2 })
    assert.ok(registry.match({ endpoint: 'rates' }))
    assert.equal(registry.match({ endpoint: 'rates' }).remaining, 0)
    assert.equal(registry.match({ endpoint: 'rates' }), undefined)
    assert.equal(registry.list()[0].triggered, 2)
  })

  it('honours probability using the injected random source', () => {
    const rolls = [0.9, 0.1, 0.5, 0.49]
    const registry = createFaultRegistry({ random: () => rolls.shift() })
    registry.add({ mode: 'unavailable', probability: 0.5 })
    const hits = [1, 2, 3, 4].map(() => Boolean(registry.match({ endpoint: 'rates' })))
    assert.deepEqual(hits, [false, true, false, true])
  })

  it('expires rules after their ttl', () => {
    let clock = 1_000_000
    const registry = createFaultRegistry({ now: () => clock })
    registry.add({ mode: 'unavailable', ttlSeconds: 10 })
    clock += 9_999
    assert.equal(registry.list().length, 1)
    clock += 2
    assert.equal(registry.list().length, 0)
    assert.equal(registry.match({ endpoint: 'rates' }), undefined)
  })

  it('caps the number of rules', () => {
    const registry = createFaultRegistry({ maxRules: 2 })
    registry.add({ mode: 'unavailable' })
    registry.add({ mode: 'unavailable' })
    assert.throws(() => registry.add({ mode: 'unavailable' }), { status: 409, code: 'FAULT_LIMIT_REACHED' })
  })

  it('removes one rule or all of them', () => {
    const registry = createFaultRegistry()
    const { id } = registry.add({ mode: 'unavailable' })
    registry.add({ mode: 'error' })
    assert.equal(registry.remove(id), true)
    assert.equal(registry.remove(id), false)
    assert.equal(registry.clear(), 1)
    assert.equal(registry.list().length, 0)
  })

  it('does not expose internal timestamps as numbers', () => {
    const registry = createFaultRegistry()
    const rule = registry.add({ mode: 'unavailable' })
    assert.match(rule.expiresAt, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal('ttlSeconds' in rule, false)
  })

  it('limits concurrent timeout holds and releases them when the client leaves', async () => {
    const registry = createFaultRegistry({ maxConcurrentHolds: 1 })
    const rule = registry.add({ mode: 'timeout', delayMs: 5000 })
    const sent = []
    const send = (_response, status, body) => sent.push({ status, code: body.error.code })
    const makeCall = () => {
      const response = Object.assign(new EventEmitter(), { destroyed: false })
      const request = { socket: { destroyed: false, destroy() { this.destroyed = true } } }
      return { response, request, done: registry.apply(rule, request, response, send) }
    }
    const first = makeCall()
    assert.equal(registry.activeHolds(), 1)
    const second = makeCall()
    assert.equal(await second.done, true)
    assert.deepEqual(sent, [{ status: 503, code: 'CARRIER_UNAVAILABLE' }])
    first.response.emit('close') // client gave up
    assert.equal(await first.done, true)
    assert.equal(registry.activeHolds(), 0)
    assert.equal(first.request.socket.destroyed, true)
  })
})
