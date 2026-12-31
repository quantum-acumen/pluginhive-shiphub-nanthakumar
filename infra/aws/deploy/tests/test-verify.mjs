import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deliveryLogs, deliveryMetrics, deliveryTrace, resolveRelease } from '../verification/verify.mjs'

const releaseSha = 'a'.repeat(40)
const anotherSha = 'b'.repeat(40)
const revisionNames = ['api', 'tracking', 'carrier']
const revisions = revisionNames.map((name) => 'arn:aws:ecs:ap-southeast-2:000000000000:task-definition/shiphub-lab-' + name + ':2')

async function releaseFixture(context) {
  const directory = await mkdtemp(join(tmpdir(), 'shiphub-verify-test-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  async function save(sha, arns = revisions, migrationPassed = true) {
    const release = join(directory, sha)
    await mkdir(release)
    await Promise.all([
      ...revisionNames.map((name, i) => writeFile(join(release, name + '.arn'), arns[i] + '\n')),
      writeFile(join(release, 'migration.arn'), 'arn:aws:ecs:ap-southeast-2:000000000000:task-definition/shiphub-lab-migration:1\n'),
      ...(migrationPassed ? [writeFile(join(release, 'migration.passed'), '2026-12-28T00:00:00Z\n')] : []),
    ])
  }
  return { directory, save }
}

test('detects the completed release matching all three ECS revisions when IMAGE_SHA is unset', async (context) => {
  const { directory, save } = await releaseFixture(context)
  await save(releaseSha)
  await save(anotherSha, [revisions[0], revisions[1], revisions[2].replace(/:2$/, ':1')])
  assert.deepEqual(await resolveRelease(directory, revisions), { sha: releaseSha, revisions })
})

test('reports the deployed SHA for an explicit missing release without silently selecting it', async (context) => {
  const { directory, save } = await releaseFixture(context)
  await save(releaseSha)
  await assert.rejects(resolveRelease(directory, revisions, { sha: anotherSha }),
    new RegExp('IMAGE_SHA=' + anotherSha + '.*ECS revisions match ' + releaseSha))
})

test('rejects incomplete or ambiguous release records', async (context) => {
  const { directory, save } = await releaseFixture(context)
  await assert.rejects(resolveRelease(join(directory, 'missing'), revisions), /SHIPHUB_DEPLOY_STATE/)
  await save(releaseSha, revisions, false)
  await assert.rejects(resolveRelease(directory, revisions), /No complete release record/)
  await writeFile(join(directory, releaseSha, 'migration.passed'), 'passed')
  await save(anotherSha)
  await assert.rejects(resolveRelease(directory, revisions), /Multiple recorded releases match ECS/)
})

test('preserves an explicit release and permits only same-family fault drill revisions', async (context) => {
  const { directory, save } = await releaseFixture(context)
  await save(releaseSha)
  const replacement = revisions[2].replace(/:2$/, ':3')
  const replacements = { carrier: replacement }
  assert.deepEqual(await resolveRelease(directory, revisions, { sha: releaseSha, replacements }),
    { sha: releaseSha, revisions: [revisions[0], revisions[1], replacement] })
  await assert.rejects(resolveRelease(directory, revisions, { sha: releaseSha, replacements: { carrier: revisions[0] } }),
    /Invalid replacement revision for carrier/)
  await assert.rejects(resolveRelease(directory, revisions, { replacements }), /Set IMAGE_SHA to the base release/)
})

const services = ['order-service', 'tracking-service', 'carrier-mock']
const delivery = { correlationId: 'verification-123', eventId: 'delivery-123', startedAt: 1_800_000_000_000 }
const traceId = '1-deadbeef-0123456789abcdef01234567'
const logs = services.map((service, i) => ({ events: [{
  timestamp: delivery.startedAt + 2,
  message: JSON.stringify({
    service, correlationId: delivery.correlationId,
    eventId: i === 1 ? 'carrier:' + delivery.eventId : delivery.eventId,
    outcome: 'verification_delivery', observedAt: delivery.startedAt + i + 1,
  }),
}] }))

test('logs require the delivery record from every service', () => {
  assert.deepEqual(deliveryLogs(logs, delivery).missing, [])
  assert.deepEqual(deliveryLogs([logs[0], { events: [] }, logs[2]], delivery).missing, ['tracking-service'])
  assert.equal(deliveryLogs(logs, { ...delivery, correlationId: 'unrelated' }).missing.length, 3)
})

test('logs match the exact scoped tracking event when deployed tracking uses v2 keys', () => {
  const trackingEventId = 'carrier:v2:' + 'a'.repeat(64)
  const entry = { ...logs[1].events[0], message: JSON.stringify({
    ...JSON.parse(logs[1].events[0].message), eventId: trackingEventId,
  }) }
  const scopedLogs = [logs[0], { events: [entry] }, logs[2]]
  assert.deepEqual(deliveryLogs(scopedLogs, { ...delivery, trackingEventId }).missing, [])
  assert.deepEqual(deliveryLogs(scopedLogs, { ...delivery, trackingEventId: 'carrier:v2:' + 'b'.repeat(64) }).missing,
    ['tracking-service'])
})

test('traces require each service in the indexed delivery trace', () => {
  const segments = services.map((service, i) => ({ Document: JSON.stringify({
    name: i === 1 ? 'tracking.process' : service, id: 'span' + i, annotations: { correlationId: delivery.correlationId },
  }) }))
  const traces = [{ Id: traceId, Segments: segments }]
  const summaries = [{ Id: traceId }]
  assert.deepEqual(deliveryTrace(traceId, summaries, traces, delivery.correlationId).missing, [])
  assert.deepEqual(deliveryTrace(traceId, summaries, [{ Id: traceId, Segments: segments.slice(0, 2) }],
    delivery.correlationId).missing, ['carrier-mock'])
  assert.deepEqual(deliveryTrace(traceId, [], traces, delivery.correlationId).missing, ['correlation annotation for delivery trace'])
})

test('metrics reject missing datapoints and observations from other runs', () => {
  const { evidence } = deliveryLogs(logs, delivery)
  const results = services.map((name, i) => ({ Id: 'service' + i, StatusCode: 'Complete',
    Values: [evidence[name].observedAt], Timestamps: [new Date(delivery.startedAt).toISOString()] }))
  assert.deepEqual(deliveryMetrics(results, evidence, delivery.startedAt).missing, [])
  assert.deepEqual(deliveryMetrics(results.slice(1), evidence, delivery.startedAt).missing, ['order-service'])
  results[1].Values[0]++
  results[2].Timestamps[0] = new Date(delivery.startedAt - 120_000).toISOString()
  assert.deepEqual(deliveryMetrics(results, evidence, delivery.startedAt).missing, ['tracking-service', 'carrier-mock'])
})
