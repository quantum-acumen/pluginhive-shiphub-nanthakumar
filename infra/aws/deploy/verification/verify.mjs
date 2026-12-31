#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const dir = fileURLToPath(new URL('.', import.meta.url))
const lab = 'shiphub-lab'
const stack = 'shiphub-lab-foundation'
const services = { api: 'order-service', tracking: 'tracking-service', carrier: 'carrier-mock' }
const tasks = Object.keys(services)
const names = Object.values(services)
const imageSha = /^[a-f0-9]{40}$/
const metricName = 'shiphub_verification_completed_at_milliseconds'
const redact = (value) => value.replace(/\b\d{12}\b/g, '[account-id]')
  .replace(/\b(?:postgres(?:ql)?|mongodb(?:\+srv)?):\/\/[^\s"'<>]+/gi, '[database-url]')
  .replace(/\bBearer\s+[^\s"',]+/gi, 'Bearer [redacted]')

async function aws(...args) {
  try {
    const { stdout } = await run('aws', [...args, '--output', 'json'], {
      env: { ...process.env, AWS_PAGER: '' }, timeout: 45_000, maxBuffer: 8 * 1024 * 1024,
    })
    return JSON.parse(stdout)
  } catch (error) {
    throw new Error('AWS ' + args.slice(0, 2).join(' ') + ' failed: ' + (error.stderr?.trim() || error.message))
  }
}

async function child(command, file, args = [], env = process.env) {
  try {
    const result = await run(command, [join(dir, file), ...args], { env, timeout: 18 * 60_000 })
    return result.stdout.trim()
  } catch (error) {
    throw new Error(redact([error.stdout?.trim(), error.stderr?.trim() || error.message].filter(Boolean).join('\n')))
  }
}

async function readRelease(directory, sha) {
  try {
    const values = await Promise.all([...tasks.map((task) => task + '.arn'), 'migration.arn', 'migration.passed']
      .map(async (name) => (await readFile(join(directory, sha, name), 'utf8')).trim()))
    return values.every(Boolean) ? values.slice(0, tasks.length) : null
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export async function resolveRelease(directory, deployedRevisions, { sha, replacements = {} } = {}) {
  if (sha) {
    const recorded = await readRelease(directory, sha)
    if (recorded) {
      const revisions = tasks.map((task, i) => {
        const replacement = replacements[task]
        if (!replacement) return recorded[i]
        if (replacement.split(':').slice(0, -1).join(':') !== recorded[i].split(':').slice(0, -1).join(':') ||
            !/^[1-9][0-9]*$/.test(replacement.split(':').at(-1))) throw new Error('Invalid replacement revision for ' + task + '.')
        return replacement
      })
      return { sha, revisions }
    }
  } else if (Object.values(replacements).some(Boolean)) {
    throw new Error('Set IMAGE_SHA to the base release when using VERIFY_*_REVISION.')
  }

  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const matches = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !imageSha.test(entry.name) || entry.name === sha) continue
    const revisions = await readRelease(directory, entry.name)
    if (revisions?.every((revision, i) => revision === deployedRevisions[i])) {
      matches.push({ sha: entry.name, revisions })
    }
  }
  if (!sha && matches.length === 1) return matches[0]
  if (matches.length > 1) {
    throw new Error('Multiple recorded releases match ECS. Set IMAGE_SHA to one of: ' + matches.map((match) => match.sha).join(', ') + '.')
  }
  if (sha && matches.length === 1) {
    throw new Error('No complete release record for IMAGE_SHA=' + sha + '. The ECS revisions match ' +
      matches[0].sha + '. Set IMAGE_SHA to that release or unset it to detect the deployed release.')
  }
  throw new Error((sha ? 'No complete release record for IMAGE_SHA=' + sha + '.' : 'No complete release record matches the ECS revisions.') +
    ' Use the AWS region, SHIPHUB_DEPLOY_STATE and SHIPHUB_TASK_MONGO_PARAMETER from the successful release. ' +
    ' If this SHA has not been deployed, complete lab.sh release before verifying it.')
}

async function waitFor(signal, check, timeout = 300_000) {
  const deadline = Date.now() + timeout
  do {
    const result = await check()
    if (!result.missing?.length) return result
    if (Date.now() >= deadline) throw new Error(signal + ' missing for ' + result.missing.join(', ') + '.')
    await delay(12_000)
  } while (true)
}

export function deliveryLogs(results, { correlationId, eventId, trackingEventId, startedAt }) {
  const evidence = {}
  for (const [i, task] of tasks.entries()) {
    const service = services[task]
    const eventIds = task === 'tracking' ? ['carrier:' + eventId, ...(trackingEventId ? [trackingEventId] : [])] : [eventId]
    for (const { message, timestamp } of results[i].events ?? []) {
      let entry
      try { entry = JSON.parse(message) } catch { continue }
      if (timestamp < startedAt || entry.correlationId !== correlationId || entry.service !== service ||
          !eventIds.includes(entry.eventId) ||
          entry.outcome !== 'verification_delivery' || !Number.isSafeInteger(entry.observedAt) ||
          entry.observedAt < startedAt) continue
      evidence[service] = {
        group: '/ecs/' + lab + '/' + task, message: entry.message ?? entry.outcome,
        observedAt: entry.observedAt, traceId: entry.traceId,
      }
    }
  }
  return { missing: names.filter((name) => !evidence[name]), evidence }
}

export function deliveryTrace(traceId, summaries, traces, correlationId) {
  if (!summaries.some(({ Id }) => Id === traceId)) return { missing: ['correlation annotation for delivery trace'] }
  const evidence = []
  const visit = (span, service) => {
    const own = names.includes(span.name) ? span.name : span.name === 'tracking.process' ? 'tracking-service' : service
    if (own && span.annotations?.correlationId === correlationId) evidence.push({ service: own, spanId: span.id, name: span.name })
    for (const child of span.subsegments ?? []) visit(child, own)
  }
  const trace = traces.find(({ Id }) => Id === traceId)
  for (const segment of trace?.Segments ?? []) visit(JSON.parse(segment.Document))
  return { missing: names.filter((name) => !evidence.some((span) => span.service === name)), evidence: { traceId, spans: evidence } }
}

export function deliveryMetrics(results, logs, startedAt) {
  const evidence = {}
  for (const [index, name] of names.entries()) {
    const result = results.find(({ Id }) => Id === 'service' + index)
    if (result?.StatusCode !== 'Complete') continue
    const match = result.Values.findIndex((value, i) =>
      value === logs[name].observedAt && Date.parse(result.Timestamps[i]) + 60_000 > startedAt)
    if (match >= 0) {
      evidence[name] = { timestamp: result.Timestamps[match], value: result.Values[match] }
    }
  }
  return { missing: names.filter((name) => !evidence[name]), evidence }
}

async function telemetry(delivery) {
  const { correlationId, startedAt } = delivery
  const logs = (await waitFor('4 logs', async () => deliveryLogs(await Promise.all(tasks.map((task) =>
    aws('logs', 'filter-log-events', '--log-group-name', '/ecs/' + lab + '/' + task, '--start-time', String(startedAt),
      '--filter-pattern', '{ $.correlationId = "' + correlationId + '" && $.outcome = "verification_delivery" }'))), delivery))).evidence
  console.log('PASS 4 logs ' + JSON.stringify(logs))

  const carrierTrace = logs['carrier-mock'].traceId
  if (!/^[a-f0-9]{32}$/.test(carrierTrace ?? '')) throw new Error('4 traces missing trace ID in the carrier delivery log.')
  const traceId = '1-' + carrierTrace.slice(0, 8) + '-' + carrierTrace.slice(8)
  const startTime = new Date(Math.floor(startedAt / 60_000) * 60_000).toISOString()
  const traces = await waitFor('4 traces', async () => {
    const { TraceSummaries } = await aws('xray', 'get-trace-summaries', '--start-time', startTime,
      '--end-time', new Date().toISOString(), '--time-range-type', 'Event',
      '--filter-expression', 'annotation.correlationId = "' + correlationId + '"')
    if (!TraceSummaries.some(({ Id }) => Id === traceId)) return deliveryTrace(traceId, TraceSummaries, [], correlationId)
    const { Traces } = await aws('xray', 'batch-get-traces', '--trace-ids', traceId)
    return deliveryTrace(traceId, TraceSummaries, Traces, correlationId)
  })
  console.log('PASS 4 traces ' + JSON.stringify(traces.evidence))

  const queries = names.map((name, index) => ({
    Id: 'service' + index,
    MetricStat: { Metric: { Namespace: 'ShipHub/Lab', MetricName: metricName,
      Dimensions: [{ Name: 'service', Value: name }] }, Period: 60, Stat: 'Maximum' },
  }))
  const metrics = await waitFor('4 metrics', async () => {
    const { MetricDataResults } = await aws('cloudwatch', 'get-metric-data', '--metric-data-queries', JSON.stringify(queries),
      '--start-time', startTime, '--end-time', new Date().toISOString())
    return deliveryMetrics(MetricDataResults, logs, startedAt)
  })
  console.log('PASS 4 metrics ' + JSON.stringify(metrics.evidence))
}

async function main() {
  try {
    process.loadEnvFile(new URL('../../../../.env.deploy', import.meta.url))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const region = process.env.AWS_REGION
  const sha = process.env.IMAGE_SHA
  if (!region || !process.env.ADMIN_EMAIL) {
    throw new Error('Set AWS_REGION and ADMIN_EMAIL for the deployed release.')
  }
  if (sha && !imageSha.test(sha)) throw new Error('IMAGE_SHA must be a 40-character release SHA.')
  let stage = '1 ECS rollout'
  try {
    const { Account } = await aws('sts', 'get-caller-identity')
    const state = process.env.SHIPHUB_DEPLOY_STATE || '/tmp/' + lab + '-' + process.getuid() + '-' + Account + '-' + region
    const { Stacks: [foundation] } = await aws('cloudformation', 'describe-stacks', '--stack-name', stack)
    const generation = foundation.StackId.split('/').at(-1)
    if (!/^[a-f0-9-]{36}$/.test(generation)) throw new Error('Could not identify the live ShipHub foundation.')
    const outputs = Object.fromEntries(foundation.Outputs.map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]))
    const binding = process.env.SHIPHUB_TASK_MONGO_PARAMETER
    if (binding && !/^\/shiphub-lab\/runtime\/isolated\/[a-z0-9-]+$/.test(binding)) {
      throw new Error('SHIPHUB_TASK_MONGO_PARAMETER must name an isolated deployment SSM parameter.')
    }
    const mongoBinding = binding ? 'isolated-' + binding.split('/').at(-1) : 'standard'
    const result = await aws('ecs', 'describe-services', '--cluster', outputs.Cluster, '--services',
      ...tasks.map((task) => lab + '-' + task))
    const deployed = tasks.map((task) => result.services.find(({ serviceName }) => serviceName === lab + '-' + task))
    if (deployed.some((service) => !service?.taskDefinition)) {
      throw new Error('All three ShipHub ECS services must exist. Complete lab.sh release before verifying.')
    }
    const directory = join(state, 'releases', generation, 'observability', mongoBinding)
    const release = await resolveRelease(directory, deployed.map(({ taskDefinition }) => taskDefinition), {
      sha, replacements: Object.fromEntries(tasks.map((task) => [task, process.env['VERIFY_' + task.toUpperCase() + '_REVISION']])),
    })
    for (const [i, task] of tasks.entries()) {
      const service = deployed[i]
      if (service.status !== 'ACTIVE' || service.taskDefinition !== release.revisions[i] || service.desiredCount !== 1 ||
          service.pendingCount !== 0 || service.runningCount !== service.desiredCount || service.deployments.length !== 1 ||
          service.deployments[0].rolloutState !== 'COMPLETED') throw new Error(task + ' is not settled on the expected revision.')
    }
    console.log('PASS 1 ECS rollout · api, tracking, carrier · ' + release.sha)

    stage = '2 readiness and public isolation'
    // Reuse the deployment ALB and dependency checks after verifying the intended revisions.
    const releaseEnv = { ...process.env, SHIPHUB_DEPLOY_STATE: state, IMAGE_SHA: release.sha }
    console.log(await child('bash', '../lab.sh', ['status'], releaseEnv))
    console.log(await child('bash', '../lab.sh', ['probe'], releaseEnv))
    console.log('PASS 2 readiness and public isolation')

    stage = '3 delivered shipment'
    const correlationId = 'verification-' + randomUUID()
    const startedAt = Date.now()
    console.log('Run ' + correlationId + ' started ' + new Date(startedAt).toISOString())
    const delivery = JSON.parse(await child('node', 'journey.mjs', ['verify', correlationId], {
      ...releaseEnv, SHIPHUB_ORIGIN: 'https://' + outputs.PublicHostname,
    }))
    console.log('PASS 3 delivered shipment ' + JSON.stringify(delivery))

    stage = '4 telemetry'
    await telemetry({ ...delivery, startedAt })
  } catch (error) {
    throw new Error(stage + ' — ' + error.message)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main() } catch (error) {
    console.error('FAIL ' + redact(error.message))
    process.exitCode = 1
  }
}
