import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDocument } from 'yaml'

process.chdir(fileURLToPath(new URL('../../../../', import.meta.url)))
const contents = (path) => readFileSync(path, 'utf8')
const yaml = (path) => {
  const document = parseDocument(contents(path))
  assert.equal(document.errors.length, 0, 'Invalid YAML in ' + path)
  return document.toJS()
}
const runbook = contents(process.argv[2] ?? 'docs/RUNBOOK.md')
const sections = new Map()
for (const match of runbook.matchAll(/^### (.+)\n<!-- alarm: (\w+) -->\n([\s\S]*?)(?=^#{2,3} |(?![\s\S]))/gm)) {
  const [, heading, id, body] = match
  assert.ok(!sections.has(id), 'Duplicate alarm section ' + id)
  sections.set(id, { anchor: heading.toLowerCase().replaceAll(' ', '-'), body })
}
assert.equal(sections.size, [...runbook.matchAll(/<!-- alarm:/g)].length, 'Every alarm marker must follow its section heading.')

const dir = await mkdtemp(join(tmpdir(), 'shiphub-runbook-'))
let generated
try {
  const prefix = 'arn:aws:'
  await writeFile(join(dir, 'foundation.json'), JSON.stringify({
    Cluster: 'lab', LoadBalancer: prefix + 'elasticloadbalancing:lab:loadbalancer/app/lab/test',
    ApiTargets: prefix + 'elasticloadbalancing:lab:targetgroup/lab/test',
  }))
  await writeFile(join(dir, 'events.json'), JSON.stringify({
    AlarmTopicArn: prefix + 'sns:lab:alarms', QueueAlarmArn: prefix + 'cloudwatch:lab:alarm:queue',
    DlqAlarmArn: prefix + 'cloudwatch:lab:alarm:dead-letter',
    TrackingQueueUrl: 'https://example.test/main', TrackingDlqUrl: 'https://example.test/dlq',
  }))
  const result = spawnSync(process.execPath, ['infra/aws/deploy/observability/dashboard.mjs', dir, 'ap-southeast-2'])
  assert.equal(result.status, 0, String(result.stderr))
  generated = JSON.parse(await readFile(join(dir, 'dashboard-template.json'), 'utf8'))
} finally {
  await rm(dir, { recursive: true, force: true })
}

const cloudAlarms = Object.entries({
  ...yaml('infra/aws/tracking-events.yml').Resources,
  ...yaml('infra/aws/deploy/cloudformation/persistent-alarms.yml').Resources,
  ...generated.Resources,
}).filter(([, resource]) => resource.Type === 'AWS::CloudWatch::Alarm')
const localAlarms = yaml('observability/prometheus-alerts.yml').groups.flatMap(({ rules }) => rules.filter(({ alert }) => alert))
const descriptions = [
  ...cloudAlarms.map(([id, { Properties }]) => [id, Properties.AlarmDescription]),
  ...localAlarms.map(({ alert, annotations }) => [alert, annotations?.description]),
]
const alarmNames = new Set(descriptions.map(([id]) => id))
for (const id of alarmNames) assert.ok(sections.has(id), 'Missing runbook section for ' + id)
for (const id of sections.keys()) assert.ok(alarmNames.has(id), 'No configured alarm for section ' + id)
for (const [id, description] of descriptions) {
  const { anchor, body } = sections.get(id)
  const first = /^docs\/RUNBOOK\.md#([^\s.]+)\. First command:\n([^\n]+)\n/.exec(description ?? '')
  assert.equal(first?.[1], anchor, 'Wrong runbook anchor for ' + id)
  const firstBlock = /```bash\n([^\n]+)/.exec(body)
  assert.ok(firstBlock, 'Missing first command in ' + id)
  assert.equal(first?.[2], firstBlock[1].trim(), 'Wrong first command for ' + id)
}
for (const [id, { Properties: alarm }] of cloudAlarms) {
  assert.ok(alarm.AlarmActions?.length && alarm.OKActions?.length, 'Missing ALARM or OK actions for ' + id)
}
const apiAlarm = generated.Resources.ApiNoHealthyTasks.Properties
assert.equal(apiAlarm.Metrics.find(({ Id }) => Id === 'healthy')?.MetricStat.Metric.MetricName, 'HealthyHostCount')
assert.equal(apiAlarm.Metrics.find(({ ReturnData }) => ReturnData)?.Expression, 'FILL(healthy, 0)')
assert.equal(apiAlarm.TreatMissingData, 'breaching')

const checked = new Set()
const repoCommands = (path) => {
  if (path.endsWith('/lab.sh')) {
    const dispatch = contents(path).split('case "$action" in').at(-1)
    return [...dispatch.matchAll(/^  ([a-z][a-z|-]*)\)/gm)].flatMap(([, action]) => action.split('|'))
  }
  if (path.endsWith('/budget.sh')) return ['verify', 'create']
}
for (const [, block] of runbook.matchAll(/```bash\n([\s\S]*?)```/g)) {
  const syntax = spawnSync('bash', ['-n', '-c', block], { encoding: 'utf8', timeout: 5000 })
  assert.equal(syntax.status, 0, syntax.stderr)
  for (const line of block.trim().split('\n')) {
    const command = line.trim()
    if (!command || command.startsWith('#')) continue
    const bare = command.replace(/"[^"]*"|'[^']*'/g, '')
    assert.ok(!/[;|&<>`\\]/.test(bare) && !command.includes('$('), 'Use one simple command per runbook line: ' + command)
    const [tool, first, second, third] = command.split(/\s+/)
    if (tool === 'bash' || tool === 'node') {
      assert.ok(first?.startsWith('infra/') && existsSync(first), 'Missing repository command: ' + first)
      const actions = repoCommands(first)
      if (actions) assert.ok(actions.includes(second), 'Unknown repository command: ' + first + ' ' + second)
    } else if (tool === 'aws') {
      const parts = [first, second, ...(second === 'wait' ? [third] : [])]
      assert.ok(parts.every((part) => /^[a-z0-9-]+$/.test(part ?? '')), 'Invalid AWS command: ' + command)
      const key = parts.join(' ')
      if (!checked.has(key)) {
        const result = spawnSync('aws', [...parts, 'help'], {
          env: { ...process.env, AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off', AWS_EC2_METADATA_DISABLED: 'true' }, timeout: 10000,
        })
        assert.equal(result.status, 0, 'Unknown AWS CLI command: ' + key + '\n' + String(result.stderr ?? result.error))
      }
      checked.add(key)
    } else {
      const result = spawnSync('bash', ['-c', 'command -v "$1"', '--', tool])
      assert.equal(result.status, 0, 'Unknown runbook command: ' + tool)
      if (tool === 'docker') {
        assert.equal(first, 'compose', 'Unknown Docker command: ' + first)
        assert.ok(/^[a-z][a-z-]*$/.test(second ?? ''), 'Missing Compose command: ' + command)
        const help = spawnSync('docker', ['compose', second, '--help'], { timeout: 5000 })
        assert.equal(help.status, 0, 'Unknown Compose command: ' + second)
      }
    }
  }
}
console.log(`Runbook check passed for ${cloudAlarms.length} CloudWatch alarms and ${localAlarms.length} local Prometheus alerts.`)
