import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

const services = ['api', 'tracking', 'carrier', 'migration']
const prefix = 'shiphub-lab'
const secretPath = '/shiphub-lab/runtime'
const mapplsPath = secretPath + '/api/mappls-world-api-key'
const mapplsEnabled = process.env.SHIPHUB_MAPPLS_ENABLED === '1'
const monitored = {
  api: ['order-service', 4000],
  tracking: ['tracking-service', 4008],
  carrier: ['carrier-mock', 4010],
}
const collectorConfig = await readFile(new URL('../observability/collector.yml', import.meta.url), 'utf8')
const { limit_mib: memoryLimit } = parseYaml(collectorConfig).processors.memory_limiter
assert.ok(Number.isInteger(memoryLimit) && memoryLimit > 0, 'Collector memory_limiter.limit_mib must be a positive integer.')
const isolatedMongo = process.env.SHIPHUB_TASK_MONGO_PARAMETER?.trim()
if (isolatedMongo && (!isolatedMongo.startsWith(secretPath + '/isolated/') || !/^[a-z0-9-]+$/.test(isolatedMongo.slice((secretPath + '/isolated/').length)))) {
  throw new Error('SHIPHUB_TASK_MONGO_PARAMETER must name an isolated deployment SSM parameter.')
}
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'))
const writeJson = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + '\n')
const labNames = (data) => JSON.parse(JSON.stringify(data)
  .replaceAll('/ecs/shiphub/', '/ecs/' + prefix + '/')
  .replace(/:parameter\/shiphub\/prod\/(api|migration)\/mongodb-uri/g,
    (original) => isolatedMongo ? ':parameter' + isolatedMongo : original)
  .replaceAll(':parameter/shiphub/prod/', ':parameter' + secretPath + '/'))

async function runtimeTemplate() {
  const source = await readJson(new URL('../iam/iam-and-logs.cfn.json', import.meta.url))
  const template = labNames(source)
  template.Description = 'ShipHub lab execution roles, CloudWatch logs and task telemetry permissions.'
  template.Parameters = {
    AppRepository: source.Parameters.AppRepository,
    CarrierRepository: source.Parameters.CarrierRepository,
    ApiRoleName: { Type: 'String' },
    TrackingRoleName: { Type: 'String' },
  }
  delete template.Resources.GitHubDeployRole
  delete template.Outputs.GitHubDeployRoleArn
  for (const name of services) {
    const title = name[0].toUpperCase() + name.slice(1)
    const group = template.Resources[title + 'LogGroup']
    delete group.DeletionPolicy
    delete group.UpdateReplacePolicy
    const statement = template.Resources[title + 'ExecutionRole'].Properties.Policies[0].PolicyDocument.Statement
      .find(({ Action }) => Action === 'ssm:GetParameters')
    if (name === 'migration') statement.Resource.push({
      'Fn::Sub': 'arn:${AWS::Partition}:ssm:${AWS::Region}:${AWS::AccountId}:parameter' + secretPath + '/migration/bootstrap-url',
    })
  }
  for (const name of Object.keys(monitored)) {
    const title = name[0].toUpperCase() + name.slice(1)
    const group = '/ecs/' + prefix + '/' + name
    for (const [suffix, logGroup] of [['Collector', group + '-collector'], ['Emf', group + '-emf']]) {
      template.Resources[title + suffix + 'LogGroup'] = {
        Type: 'AWS::Logs::LogGroup',
        Properties: { LogGroupName: logGroup, RetentionInDays: 7 },
      }
    }
    const logAccess = template.Resources[title + 'ExecutionRole'].Properties.Policies[0].PolicyDocument.Statement
      .find(({ Action }) => Array.isArray(Action) && Action.includes('logs:PutLogEvents'))
    logAccess.Resource = [logAccess.Resource, { 'Fn::GetAtt': [title + 'CollectorLogGroup', 'Arn'] }]
    template.Resources[title + 'TelemetryPolicy'] = {
      Type: 'AWS::IAM::Policy',
      Properties: {
        PolicyName: 'ShipHubTelemetry',
        Roles: [{ Ref: name === 'carrier' ? 'CarrierTaskRole' : title + 'RoleName' }],
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow', Action: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords'], Resource: '*',
            },
            {
              Effect: 'Allow', Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              Resource: { 'Fn::GetAtt': [title + 'EmfLogGroup', 'Arn'] },
            },
          ],
        },
      },
    }
  }
  const apiLogs = template.Resources.ApiExecutionRole.Properties.Policies[0].PolicyDocument.Statement
    .find(({ Action }) => Array.isArray(Action) && Action.includes('logs:PutLogEvents'))
  apiLogs.Resource.push({ 'Fn::Sub': 'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:/ecs/shiphub-lab/bulk-workers:log-stream:*' })
  for (const name of Object.keys(monitored)) {
    const title = name[0].toUpperCase() + name.slice(1)
    const [{ Ref: role }] = template.Resources[title + 'TelemetryPolicy'].Properties.Roles
    assert.ok(Object.hasOwn(template.Parameters, role) || Object.hasOwn(template.Resources, role),
      `${title}TelemetryPolicy references an undeclared role: ${role}`)
  }
  return template
}

function labTask(name, source) {
  const task = labNames(source)
  task.family = prefix + '-' + name
  const [container] = task.containerDefinitions
  if (name === 'tracking') {
    container.healthCheck.command = container.healthCheck.command.map((arg) => arg.replace('/health/live', '/health/ready'))
  }
  if (name === 'migration') {
    const arn = container.secrets.find(({ name }) => name === 'DATABASE_URL').valueFrom
    container.secrets.push({ name: 'POSTGRES_BOOTSTRAP_URL', valueFrom: arn.replace('order-database-url', 'bootstrap-url') })
  }
  if (name === 'api' && mapplsEnabled && !container.secrets.some(({ name }) => name === 'MAPPLS_WORLD_API_KEY')) {
    const { valueFrom } = container.secrets.find(({ name }) => name === 'DATABASE_URL')
    container.secrets.push({ name: 'MAPPLS_WORLD_API_KEY', valueFrom: valueFrom.split(':parameter')[0] + ':parameter' + mapplsPath })
  }
  if (name in monitored) {
    const [service, port] = monitored[name]
    container.environment.push(
      { name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: 'http://127.0.0.1:4318' },
      { name: 'METRICS_LOOPBACK_ONLY', value: 'true' },
    )
    const config = collectorConfig.replaceAll('APP_TASK', name)
      .replaceAll('APP_SERVICE', service).replaceAll('APP_PORT', String(port))
    const logs = structuredClone(container.logConfiguration)
    logs.options['awslogs-group'] += '-collector'
    logs.options.mode = 'non-blocking'
    task.containerDefinitions.push({
      name: 'collector',
      image: 'public.ecr.aws/aws-observability/aws-otel-collector:v0.45.1@' +
        'sha256:4eabdc3213c7897d12df8daa4b8f1bf2fd3ebffc72ccdb8279102169a932342e',
      essential: false,
      memory: 160,
      memoryReservation: 128,
      environment: [
        { name: 'AOT_CONFIG_CONTENT', value: config },
        { name: 'GOMEMLIMIT', value: '100MiB' },
        { name: 'AWS_REGION', value: logs.options['awslogs-region'] },
      ],
      logConfiguration: logs,
    })
  }
  return task
}

const [mode, target] = process.argv.slice(2)
if (mode === 'runtime') {
  await writeJson(target, await runtimeTemplate())
} else if (mode === 'tasks' || mode === 'check') {
  const template = await runtimeTemplate()
  for (const name of services) {
    const file = mode === 'check' ? new URL('../task-definitions/' + name + '.json', import.meta.url) : join(target, name + '.json')
    const task = labTask(name, await readJson(file))
    const [container] = task.containerDefinitions
    const title = name[0].toUpperCase() + name.slice(1)
    const role = template.Resources[title + 'ExecutionRole'].Properties
    const arnPath = (arn) => arn.split(':parameter')[1]
    const policy = role.Policies[0].PolicyDocument.Statement.find(({ Action }) => Action === 'ssm:GetParameters')
    const authorized = policy.Resource.map((arn) => arnPath(arn['Fn::Sub']))
    if (!container.secrets.some(({ name }) => name === 'MAPPLS_WORLD_API_KEY')) {
      const index = authorized.indexOf(mapplsPath)
      if (index >= 0) authorized.splice(index, 1)
    }
    assert.deepEqual(container.secrets.map(({ valueFrom }) => arnPath(valueFrom)).sort(), authorized.sort())
    assert.equal(container.logConfiguration.options['awslogs-group'], template.Resources[title + 'LogGroup'].Properties.LogGroupName)
    assert.deepEqual(task.runtimePlatform, { operatingSystemFamily: 'LINUX', cpuArchitecture: 'X86_64' })
    if (name in monitored) {
      const collector = task.containerDefinitions[1]
      assert.equal(collector.essential, false)
      assert.equal(collector.logConfiguration.options['awslogs-group'],
        template.Resources[title + 'CollectorLogGroup'].Properties.LogGroupName)
      assert.match(collector.image, /:v[0-9]+\.[0-9]+\.[0-9]+@sha256:[a-f0-9]{64}$/)
    }
    if (mode === 'tasks') await writeJson(file, task)
  }
  console.log('ShipHub task bindings passed the offline check.')
} else {
  throw new Error('Usage: node prepare.mjs check | runtime <file> | tasks <directory>')
}
