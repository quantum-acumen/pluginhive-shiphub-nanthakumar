import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const [state, region] = process.argv.slice(2)
const read = async (name) => JSON.parse(await readFile(join(state, name + '.json'), 'utf8'))
const [foundation, events] = await Promise.all([read('foundation'), read('events')])
const alb = foundation.LoadBalancer.split('loadbalancer/')[1]
const target = foundation.ApiTargets.split(':').at(-1)
const cluster = foundation.Cluster.split('/').at(-1)
const services = { api: 'order-service', tracking: 'tracking-service', carrier: 'carrier-mock' }
const lab = 'shiphub-lab'
const namespace = 'ShipHub/Lab'
const alarmArns = [events.QueueAlarmArn, events.DlqAlarmArn]
// Older lab state can still render the dashboard before the events stack is updated.
if (events.AlarmTopicArn) alarmArns.push('${ApiNoHealthyTasks.Arn}')

function graph(title, metrics, x, y, width = 8, type = 'timeSeries') {
  return { type: 'metric', x, y, width, height: 6, properties: { title, region, metrics, period: 60, view: type, stat: 'Average' } }
}

const elb = (name, settings = {}) => ['AWS/ApplicationELB', name, 'LoadBalancer', alb, settings]
const cloudFront = (name, stat) => ['AWS/CloudFront', name, 'DistributionId', foundation.DistributionId, 'Region', 'Global',
  { stat, region: 'us-east-1', label: 'CloudFront ' + name }]
const business = (name, service, settings) => [namespace, name, 'service', service, settings]
const queue = (name, url, label, stat = 'Maximum') => ['AWS/SQS', name, 'QueueName', url.split('/').at(-1), { label, stat }]
const widgets = [
  graph('Front door requests', [elb('RequestCount', { stat: 'Sum' })], 0, 0),
  graph('Front door errors', ['HTTPCode_ELB_5XX_Count', 'HTTPCode_Target_5XX_Count', 'HTTPCode_Target_4XX_Count']
    .map((name) => elb(name, { stat: 'Sum' })), 8, 0),
  graph('Front door latency (seconds)', ['p50', 'p95', 'p99'].map((stat) => elb('TargetResponseTime', { stat, label: stat })), 16, 0),
]
if (foundation.DistributionId) {
  widgets[0].properties.metrics.push(cloudFront('Requests', 'Sum'))
  for (const name of ['4xxErrorRate', '5xxErrorRate']) {
    const metric = cloudFront(name, 'Average')
    metric.at(-1).yAxis = 'right'
    widgets[1].properties.metrics.push(metric)
  }
}
for (const [index, [task, service]] of Object.entries(services).entries()) {
  const utilization = ['CPUUtilization', 'MemoryUtilization'].map((metric) =>
    ['AWS/ECS', metric, 'ClusterName', cluster, 'ServiceName', lab + '-' + task])
  const health = [business('shiphub_ready_tasks', service, { label: 'App readiness (0 or 1)', yAxis: 'right' })]
  if (task === 'api') {
    health.push(['AWS/ApplicationELB', 'HealthyHostCount', 'TargetGroup', target, 'LoadBalancer', alb,
      { stat: 'Minimum', label: 'Healthy ALB targets', yAxis: 'right' }])
  }
  widgets.push(graph(service + ' · utilization and readiness', [...utilization, ...health], index * 8, 6))
}

widgets.push(
  graph('Orders, labels and failures', [
    business('shiphub_order_creations_total', services.api, { stat: 'Sum', label: 'Orders' }),
    business('shiphub_labels_total', services.api, { stat: 'Sum', label: 'Labels' }),
    ...Object.values(services).map((service) =>
      business('shiphub_operation_failures_total', service, { stat: 'Sum', label: service + ' failures' })),
  ], 0, 12),
  graph('Tracking queue and dead-letter queue', [
    queue('ApproximateNumberOfMessagesVisible', events.TrackingQueueUrl, 'Visible'),
    queue('ApproximateNumberOfMessagesNotVisible', events.TrackingQueueUrl, 'In flight'),
    queue('ApproximateAgeOfOldestMessage', events.TrackingQueueUrl, 'Oldest message (s)'),
    queue('ApproximateNumberOfMessagesVisible', events.TrackingDlqUrl, 'Dead letters'),
    queue('NumberOfMessagesDeleted', events.TrackingQueueUrl, 'Deleted', 'Sum'),
  ], 8, 12),
  { type: 'alarm', x: 16, y: 12, width: 8, height: 6,
    properties: { title: 'ShipHub alarms', alarms: alarmArns } },
  { type: 'log', x: 0, y: 18, width: 24, height: 6, properties: {
    region, title: 'Recent errors', view: 'table',
    query: Object.keys(services).flatMap((task) => [task, task + '-collector'])
      .map((group) => "SOURCE '/ecs/" + lab + "/" + group + "'").join(' | ') +
      '\n| fields @timestamp, @log, correlationId, outcome, @message' +
      '\n| filter level = "error" or @message like /(?i)error|accessdenied|failed/' +
      '\n| sort @timestamp desc\n| limit 25',
  } },
)

const template = { AWSTemplateFormatVersion: '2010-09-09', Resources: {
  Dashboard: { Type: 'AWS::CloudWatch::Dashboard', Properties: {
    DashboardName: 'ShipHub-Lab-' + region,
    DashboardBody: events.AlarmTopicArn ? { 'Fn::Sub': JSON.stringify({ widgets }) } : JSON.stringify({ widgets }),
  } },
} }
if (events.AlarmTopicArn) {
  template.Resources.ApiNoHealthyTasks = {
    Type: 'AWS::CloudWatch::Alarm',
    Properties: {
      AlarmDescription: 'docs/RUNBOOK.md#api-has-no-healthy-tasks. First command:\n' +
        'bash infra/aws/deploy/lab.sh status\nThe API has zero healthy ALB targets in three of five minutes. Missing samples count as zero.',
      Metrics: [
        {
          Id: 'healthy', ReturnData: false,
          MetricStat: {
            Metric: {
              Namespace: 'AWS/ApplicationELB', MetricName: 'HealthyHostCount',
              Dimensions: [{ Name: 'LoadBalancer', Value: alb }, { Name: 'TargetGroup', Value: target }],
            },
            Period: 60, Stat: 'Maximum',
          },
        },
        { Id: 'healthy_or_zero', Expression: 'FILL(healthy, 0)', ReturnData: true },
      ],
      EvaluationPeriods: 5,
      DatapointsToAlarm: 3,
      Threshold: 1,
      ComparisonOperator: 'LessThanThreshold',
      TreatMissingData: 'breaching',
      AlarmActions: [events.AlarmTopicArn],
      OKActions: [events.AlarmTopicArn],
    },
  }
  template.Outputs = { ApiNoHealthyTasksAlarmName: { Value: { Ref: 'ApiNoHealthyTasks' } } }
}
await writeFile(join(state, 'dashboard-template.json'), JSON.stringify(template, null, 2))
