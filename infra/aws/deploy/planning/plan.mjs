import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { databaseAddress } from '../../../../server/db/databaseAddress.js'

const tasks = ['api', 'tracking', 'carrier', 'migration']
const read = async (name) => JSON.parse(await readFile(new URL(name, import.meta.url), 'utf8'))
const settingNames = Object.keys(await read('./settings.example.json'))
const templates = Object.fromEntries(await Promise.all(tasks.map(async (name) => [name, await read(`../task-definitions/${name}.json`)])))

function fail(message) {
  throw new Error(message)
}

function settingsFor(settings, sha) {
  for (const key of settingNames) {
    if (key === 'OPENSEARCH_URL' && settings[key] === '') continue
    if (typeof settings[key] !== 'string' || !settings[key].trim() || settings[key] === 'OPEN') fail(`Deployment setting ${key} is open.`)
    if (/[\r\n]/.test(settings[key])) fail(`Deployment setting ${key} must be on one line.`)
  }
  if (Object.keys(settings).some((name) => !settingNames.includes(name))) fail('Deployment settings contain unknown keys.')
  if (!/^[a-f0-9]{40}$/.test(sha ?? '')) fail('A full Git commit SHA is required.')
  if (!/^\d{12}$/.test(settings.AWS_ACCOUNT_ID) || !/^[a-z]{2}-[a-z]+-\d+$/.test(settings.AWS_REGION)) fail('Invalid AWS account or region.')
  if ([settings.APP_REPOSITORY, settings.CARRIER_REPOSITORY].some((name) => !/^[a-z0-9][a-z0-9._/-]+$/.test(name)) ||
      settings.APP_REPOSITORY === settings.CARRIER_REPOSITORY) fail('Choose two distinct ECR repository names.')
  const roles = settingNames.filter((name) => name.endsWith('_ROLE_ARN')).map((name) => settings[name])
  if (new Set(roles).size !== roles.length || roles.some((arn) =>
    !arn.startsWith(`arn:aws:iam::${settings.AWS_ACCOUNT_ID}:role/`))) fail('Supply distinct task and execution roles in the deployment account.')
  const network = JSON.parse(settings.MIGRATION_NETWORK_CONFIGURATION).awsvpcConfiguration
  if (!network || network.assignPublicIp !== 'DISABLED' || !network.subnets?.length || !network.securityGroups?.length ||
      network.subnets.some((id) => !/^subnet-[\da-f]+$/.test(id)) || network.securityGroups.some((id) => !/^sg-[\da-f]+$/.test(id))) {
    fail('Supply private migration subnets and security groups with assignPublicIp set to DISABLED.')
  }
  for (const key of ['CLIENT_ORIGIN', 'CARRIER_API_URL', 'TRACKING_SERVICE_INTERNAL_URL',
    'ORDER_SERVICE_INTERNAL_URL', 'SHIPHUB_WEBHOOK_URL', 'TRACKING_QUEUE_URL', 'TRACKING_DLQ_URL', 'OPENSEARCH_URL']) {
    if (key === 'OPENSEARCH_URL' && settings[key] === '') continue
    let url
    try { url = new URL(settings[key]) } catch { fail(`Deployment setting ${key} needs a valid URL.`) }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
        /^(localhost(?:\.|$)|127\.|0\.|\[::)/i.test(url.hostname) || url.hostname.endsWith('.localhost')) {
      fail(`Deployment setting ${key} needs a non-loopback URL without credentials.`)
    }
  }
  const client = new URL(settings.CLIENT_ORIGIN)
  if (client.protocol !== 'https:' || ![client.origin, client.origin + '/'].includes(settings.CLIENT_ORIGIN)) fail('CLIENT_ORIGIN must be the public HTTPS origin.')
  const queuePrefix = `https://sqs.${settings.AWS_REGION}.amazonaws.com/${settings.AWS_ACCOUNT_ID}/`
  if (settings.TRACKING_QUEUE_URL === settings.TRACKING_DLQ_URL ||
      [settings.TRACKING_QUEUE_URL, settings.TRACKING_DLQ_URL].some((url) => !url.startsWith(queuePrefix))) fail('Set distinct queue URLs in the deployment account and region.')
  const registry = `${settings.AWS_ACCOUNT_ID}.dkr.ecr.${settings.AWS_REGION}.amazonaws.com`
  return { ...settings, IMAGE_SHA: sha, REGISTRY: registry }
}

function render(template, values) {
  if (typeof template === 'string') return template.replace(/\$\{([A-Z_]+)\}/g, (_, name) => values[name] ?? fail(`Unknown task placeholder ${name}.`))
  if (Array.isArray(template)) return template.map((entry) => render(entry, values))
  if (template && typeof template === 'object') return Object.fromEntries(Object.entries(template).map(([key, value]) => [key, render(value, values)]))
  return template
}

const bindings = {
  api: { command: ['node', 'server/index.js'], ports: [4000, 4007], variables: ['PORT', 'INTERNAL_API_PORT'], secretNames: ['ADMIN_PASSWORD', 'CARRIER_MOCK_API_KEY', 'CARRIER_WEBHOOK_SECRET', 'DATABASE_URL', 'INTERNAL_EVENT_SECRET', 'JWT_SECRET', 'MONGODB_URI', 'REDIS_URL', 'USER_ADMIN_API_KEY'] },
  tracking: { command: ['node', 'tracking-service/index.js'], ports: [4008], variables: ['TRACKING_SERVICE_PORT'], secretNames: ['INTERNAL_EVENT_SECRET', 'TRACKING_DATABASE_URL'] },
  carrier: { command: ['node', 'server.js'], ports: [4010], variables: ['PORT'], secretNames: ['CARRIER_MOCK_API_KEY', 'CARRIER_WEBHOOK_SECRET'] },
  migration: { command: ['node', 'server/scripts/deploy-migrations.js'], ports: [], variables: [], secretNames: ['DATABASE_URL', 'MONGODB_URI', 'TRACKING_DATABASE_URL'] },
}

function checkTask(name, task, values) {
  const expected = bindings[name]
  assert.deepEqual(task.requiresCompatibilities, ['FARGATE'])
  assert.equal(task.networkMode, 'awsvpc')
  assert.equal(task.family, `shiphub-${name}`)
  assert.equal(task.containerDefinitions.length, 1)
  const [container] = task.containerDefinitions
  assert.equal(container.name, name)
  assert.ok(container.essential)
  assert.notEqual(task.taskRoleArn, task.executionRoleArn)
  assert.deepEqual(container.command, expected.command)
  assert.match(container.image, new RegExp(`:${values.IMAGE_SHA}$`))
  assert.equal(container.image.split('/')[0], values.REGISTRY)
  assert.ok({ 256: [512, 1024, 2048], 512: [1024, 2048, 3072, 4096] }[task.cpu]?.includes(Number(task.memory)))
  const environment = Object.fromEntries(container.environment.map(({ name, value }) => [name, value]))
  assert.equal(environment.NODE_ENV, 'production')
  assert.deepEqual((container.portMappings ?? []).map(({ containerPort }) => containerPort), expected.ports)
  assert.deepEqual(expected.variables.map((field) => Number(environment[field])), expected.ports)
  if (expected.ports.length) {
    assert.match(container.healthCheck.command.at(-1), new RegExp(`127\\.0\\.0\\.1:${expected.ports[0]}/health/live`))
  } else {
    assert.equal(container.healthCheck, undefined)
    assert.equal(environment.RELEASE_SHA, values.IMAGE_SHA)
  }
  if (['api', 'tracking'].includes(name)) assert.equal(environment.RUN_STARTUP_MIGRATIONS, 'false')
  assert.deepEqual(container.secrets.map((entry) => entry.name).sort(), expected.secretNames)
  for (const { name: key, valueFrom } of container.secrets) {
    assert.ok(!Object.hasOwn(environment, key))
    assert.ok(valueFrom.startsWith(`arn:aws:ssm:${values.AWS_REGION}:${values.AWS_ACCOUNT_ID}:parameter/shiphub/prod/`))
    assert.match(valueFrom, /parameter\/shiphub\/prod\/[a-z-/]+$/)
  }
  assert.ok(![...container.environment, ...container.secrets].some(({ name }) =>
    /^(AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN)$/.test(name)))
  assert.equal(container.logConfiguration.logDriver, 'awslogs')
  assert.equal(container.logConfiguration.options['awslogs-group'], `/ecs/shiphub/${name}`)
  assert.equal(container.logConfiguration.options['awslogs-region'], values.AWS_REGION)
}

function renderedTasks(settings, sha) {
  const values = settingsFor(settings, sha)
  return Object.fromEntries(tasks.map((name) => {
    const task = render(templates[name], values)
    checkTask(name, task, values)
    return [name, task]
  }))
}

const [mode, output] = process.argv.slice(2)
if (mode === 'render') {
  const result = renderedTasks(JSON.parse(process.env.DEPLOY_SETTINGS ?? '{}'), process.env.IMAGE_SHA)
  await mkdir(output, { recursive: true })
  await Promise.all(tasks.map((name) => writeFile(resolve(output, `${name}.json`), JSON.stringify(result[name], null, 2) + '\n')))
} else if (mode === 'check') {
  const account = '123456789012'
  const region = 'us-east-1'
  const seed = Object.fromEntries(settingNames.map((key) => [key, key.endsWith('_ROLE_ARN') ? `arn:aws:iam::${account}:role/test-${key}` : 'fixture']))
  const valid = { ...seed, AWS_ACCOUNT_ID: account, AWS_REGION: region, APP_REPOSITORY: 'test-app', CARRIER_REPOSITORY: 'test-carrier',
    MIGRATION_NETWORK_CONFIGURATION: JSON.stringify({ awsvpcConfiguration: { subnets: ['subnet-012345'], securityGroups: ['sg-012345'], assignPublicIp: 'DISABLED' } }),
    CLIENT_ORIGIN: 'https://shiphub.example.test', CARRIER_API_URL: 'http://carrier.example.test:4010',
    TRACKING_SERVICE_INTERNAL_URL: 'http://tracking.example.test:4008', ORDER_SERVICE_INTERNAL_URL: 'http://api.example.test:4007',
    SHIPHUB_WEBHOOK_URL: 'http://api.example.test:4000/api/v1/webhooks/carriers', OPENSEARCH_URL: 'https://search.example.test',
    TRACKING_QUEUE_URL: `https://sqs.${region}.amazonaws.com/${account}/test-queue`, TRACKING_DLQ_URL: `https://sqs.${region}.amazonaws.com/${account}/test-dlq`,
  }
  const sha = 'a'.repeat(40)
  renderedTasks(valid, sha)
  renderedTasks({ ...valid, OPENSEARCH_URL: '' }, sha)
  const iam = await read('../cloudformation/iam-and-logs.cfn.json')
  for (const name of tasks) {
    const title = name[0].toUpperCase() + name.slice(1)
    const [container] = templates[name].containerDefinitions
    const role = iam.Resources[`${title}ExecutionRole`].Properties
    const statements = role.Policies[0].PolicyDocument.Statement
    assert.equal(role.AssumeRolePolicyDocument.Statement[0].Principal.Service, 'ecs-tasks.amazonaws.com')
    const injection = statements.find(({ Action }) => Action === 'ssm:GetParameters').Resource
    assert.deepEqual(injection.map((entry) => entry['Fn::Sub'].split(':parameter')[1]).sort(),
      container.secrets.map(({ valueFrom }) => valueFrom.split(':parameter')[1]).sort())
    const group = iam.Resources[`${title}LogGroup`].Properties
    assert.equal(group.LogGroupName, container.logConfiguration.options['awslogs-group'])
    assert.equal(group.RetentionInDays, name === 'migration' ? 30 : 14)
  }
  const workflow = await readFile(new URL('../../../../.github/workflows/deploy.yml', import.meta.url), 'utf8')
  const ci = await readFile(new URL('../../../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  assert.match(workflow, /workflow_run:\s+workflows: \[CI\]\s+branches: \[main\]/)
  assert.match(workflow, /github\.event\.workflow_run\.conclusion == 'success'/)
  assert.match(workflow, /id-token: write/)
  assert.doesNotMatch(workflow, /aws-access-key-id|aws-secret-access-key/)
  assert.match(ci, /infra\/aws\/deploy\/planning\/plan\.mjs check/)
  assert.throws(() => renderedTasks(valid, 'latest'), /commit SHA/)
  assert.throws(() => renderedTasks({ ...valid, ECS_CLUSTER: 'OPEN' }, sha), /ECS_CLUSTER is open/)
  assert.throws(() => renderedTasks({ ...valid, API_TASK_ROLE_ARN: valid.API_EXECUTION_ROLE_ARN }, sha), /distinct/)
  assert.throws(() => renderedTasks({ ...valid, CARRIER_API_URL: 'http://localhost:4010' }, sha), /non-loopback/)
  for (const [name, address] of Object.entries({
    DATABASE_URL: 'postgresql://127.1/shiphub',
    TRACKING_DATABASE_URL: 'postgresql://[::ffff:127.0.0.1]/shiphub',
    MONGODB_URI: 'mongodb://db.example.test:27017,localhost:27017/shiphub',
  })) {
    assert.throws(() => databaseAddress({ NODE_ENV: 'production', [name]: address }, name), new RegExp(name))
    assert.throws(() => databaseAddress({ NODE_ENV: 'production' }, name), /required/)
    assert.equal(databaseAddress({ NODE_ENV: 'development', [name]: address }, name), address)
  }
  console.log('Day 40 offline check passed for API, tracking worker, carrier mock and migration.')
  console.log('Verified immutable images, distinct IAM roles, SSM references, port/probe wiring and production database guards.')
} else {
  fail('Usage: node plan.mjs check | render <output-directory>')
}
