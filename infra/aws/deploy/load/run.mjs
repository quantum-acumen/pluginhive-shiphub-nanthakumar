import { spawnSync } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { plan } from './settings.mjs'

const [workload, profile, run] = process.argv.slice(2)
plan(workload, profile)
if (!/^[a-zA-Z0-9_-]{1,60}$/.test(run ?? '')) throw new Error('Pass a unique run ID.')
const script = (name) => fileURLToPath(new URL('./' + name + '.mjs', import.meta.url))
const dir = await mkdtemp(join(tmpdir(), 'shiphub-performance-'))
const fixtures = join(dir, 'data')
const points = join(dir, 'points.jsonl')

try {
  const seed = spawnSync(process.execPath, [script('seed'), fixtures, profile,
    ...(workload === 'rates' ? ['--rates-only'] : [])], { stdio: 'inherit' })
  if (seed.status !== 0) throw new Error('The fixture setup failed.')

  const tokens = (await readFile(join(fixtures, 'tokens'), 'utf8')).trim()
  const started = new Date().toISOString()
  const k6 = spawnSync('k6', ['run', '--no-usage-report', '--no-color', '--quiet', '--out', 'json=' + points, script(workload)], {
    stdio: 'inherit',
    env: {
      PATH: process.env.PATH,
      SHIPHUB_LOAD_ORIGIN: process.env.SHIPHUB_LOAD_ORIGIN,
      SHIPHUB_LOAD_FIXTURES: join(fixtures, 'fixtures.json'),
      ...(workload === 'rates' ? { SHIPHUB_LOAD_SELLER_TOKENS: tokens } :
        { CARRIER_WEBHOOK_SECRET: process.env.CARRIER_WEBHOOK_SECRET }),
      SHIPHUB_LOAD_RUN: run,
      SHIPHUB_LOAD_PROFILE: profile,
    },
  })
  const ended = new Date().toISOString()
  if (k6.error) throw new Error('k6 could not start.')

  const minutes = new Map()
  const slow = []
  const failures = {}
  const stageTotals = {}
  for await (const line of createInterface({ input: createReadStream(points), crlfDelay: Infinity })) {
    const { type, metric, data } = JSON.parse(line)
    if (type !== 'Point' || metric !== 'endpoint_latency') continue
    const minute = data.time.slice(0, 16) + ':00Z'
    minutes.set(minute, (minutes.get(minute) ?? 0) + 1)
    const { correlation, status, outcome, scenario } = data.tags
    const stage = stageTotals[scenario] ??= { attempts: 0, successes: 0, failures: {} }
    stage.attempts++
    if (outcome === 'failure') {
      failures[status] = (failures[status] ?? 0) + 1
      stage.failures[status] = (stage.failures[status] ?? 0) + 1
    } else {
      stage.successes++
      slow.push({ correlation, milliseconds: data.value, time: data.time })
    }
  }
  const [busiestUtcMinute, attempts] = [...minutes.entries()].sort((a, b) => b[1] - a[1])[0] ?? []
  const slowestSuccessfulRequests = slow.sort((a, b) => b.milliseconds - a.milliseconds).slice(0, 5)
  console.log(JSON.stringify({ run, started, ended, busiestUtcMinute, attempts, failures, stageTotals,
    slowestSuccessfulRequests }))
  process.exitCode = k6.status ?? 1
} finally {
  await rm(dir, { recursive: true, force: true })
}
