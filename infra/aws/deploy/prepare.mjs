import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const services = ['api', 'tracking', 'carrier', 'migration']
const prefix = 'shiphub-day41'
const isolatedMongo = process.env.DAY41_TASK_MONGO_PARAMETER?.trim()
if (isolatedMongo && !/^\/shiphub-day41\/prod\/isolated\/[a-z0-9-]+$/.test(isolatedMongo)) {
  throw new Error('DAY41_TASK_MONGO_PARAMETER must name an isolated Day 41 SSM parameter.')
}
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'))
const writeJson = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + '\n')
const labNames = (data) => JSON.parse(JSON.stringify(data)
  .replaceAll('/ecs/shiphub/', '/ecs/' + prefix + '/')
  .replaceAll(':parameter/shiphub/prod/', ':parameter/' + prefix + '/prod/')
  .replace(/:parameter\/shiphub-day41\/prod\/(api|migration)\/mongodb-uri/g,
    (original) => isolatedMongo ? ':parameter' + isolatedMongo : original))

async function runtimeTemplate() {
  const source = await readJson(new URL('./iam-and-logs.cfn.json', import.meta.url))
  const template = labNames(source)
  template.Description = 'Day 41 lab execution roles, CloudWatch logs, and empty carrier and migration task roles.'
  template.Parameters = { AppRepository: source.Parameters.AppRepository, CarrierRepository: source.Parameters.CarrierRepository }
  delete template.Resources.GitHubDeployRole
  delete template.Outputs.GitHubDeployRoleArn
  for (const name of services) {
    const title = name[0].toUpperCase() + name.slice(1)
    const group = template.Resources[title + 'LogGroup']
    delete group.DeletionPolicy
    delete group.UpdateReplacePolicy
    const statement = template.Resources[title + 'ExecutionRole'].Properties.Policies[0].PolicyDocument.Statement
      .find(({ Action }) => Action === 'ssm:GetParameters')
    if (name === 'api') statement.Resource = statement.Resource.filter((arn) => !arn['Fn::Sub'].endsWith('/redis-url'))
    if (name === 'migration') statement.Resource.push({
      'Fn::Sub': 'arn:${AWS::Partition}:ssm:${AWS::Region}:${AWS::AccountId}:parameter/shiphub-day41/prod/migration/bootstrap-url',
    })
  }
  return template
}

function labTask(name, source) {
  const task = labNames(source)
  task.family = prefix + '-' + name
  const [container] = task.containerDefinitions
  if (name === 'api') container.secrets = container.secrets.filter(({ name }) => name !== 'REDIS_URL')
  if (name === 'tracking') {
    container.healthCheck.command = container.healthCheck.command.map((arg) => arg.replace('/health/live', '/health/ready'))
  }
  if (name === 'migration') {
    const arn = container.secrets.find(({ name }) => name === 'DATABASE_URL').valueFrom
    container.secrets.push({ name: 'POSTGRES_BOOTSTRAP_URL', valueFrom: arn.replace('order-database-url', 'bootstrap-url') })
  }
  return task
}

const [mode, target] = process.argv.slice(2)
if (mode === 'runtime') {
  await writeJson(target, await runtimeTemplate())
} else if (mode === 'tasks' || mode === 'check') {
  const template = await runtimeTemplate()
  for (const name of services) {
    const file = mode === 'check' ? new URL('./task-definitions/' + name + '.json', import.meta.url) : join(target, name + '.json')
    const task = labTask(name, await readJson(file))
    const [container] = task.containerDefinitions
    const title = name[0].toUpperCase() + name.slice(1)
    const role = template.Resources[title + 'ExecutionRole'].Properties
    const arnPath = (arn) => arn.split(':parameter')[1]
    const policy = role.Policies[0].PolicyDocument.Statement.find(({ Action }) => Action === 'ssm:GetParameters')
    assert.deepEqual(container.secrets.map(({ valueFrom }) => arnPath(valueFrom)).sort(),
      policy.Resource.map((arn) => arnPath(arn['Fn::Sub'])).sort())
    assert.equal(container.logConfiguration.options['awslogs-group'], template.Resources[title + 'LogGroup'].Properties.LogGroupName)
    assert.deepEqual(task.runtimePlatform, { operatingSystemFamily: 'LINUX', cpuArchitecture: 'X86_64' })
    if (mode === 'tasks') await writeJson(file, task)
  }
  console.log('Day 41 task bindings passed the offline check.')
} else {
  throw new Error('Usage: node prepare.mjs check | runtime <file> | tasks <directory>')
}
