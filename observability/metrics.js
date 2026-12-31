const counters = new Map()
const gauges = new Map()
const histograms = new Map()
let oldestProjectionEvent = null
let oldestSearchEvent = null

export function setOldestProjectionEvent(occurredAt) {
  oldestProjectionEvent = occurredAt
}

export function setOldestSearchEvent(occurredAt) {
  oldestSearchEvent = occurredAt
}

const histogramBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30]

function labelKey(labels = {}) {
  return JSON.stringify(Object.entries(labels).sort(([left], [right]) => left.localeCompare(right)))
}

function labelsText(labels = {}) {
  const entries = Object.entries(labels)
  return entries.length
    ? `{${entries.map(([key, value]) => `${key}="${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`).join(',')}}`
    : ''
}

function increment(map, name, labels = {}, amount = 1) {
  const key = labelKey(labels)
  const metric = map.get(name) ?? new Map()
  metric.set(key, { labels, value: (metric.get(key)?.value ?? 0) + amount })
  map.set(name, metric)
}

// Order Step 15.1 -> Increment the creation counter on the insert path. Matching retries return before this call.
export function recordOrderCreated() {
  increment(counters, 'shiphub_order_creations_total')
}

export const loopbackAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

export function recordLabelCreated() {
  increment(counters, 'shiphub_labels_total')
}

export function recordOperationFailure() {
  increment(counters, 'shiphub_operation_failures_total')
}

export function recordVerifiedDelivery(correlationId, fields, writeLog) {
  if (!/^(?:verification|day42)-[a-f0-9-]{36}$/.test(correlationId ?? '')) return
  const metric = 'shiphub_verification_completed_at_milliseconds'
  const previous = gauges.get(metric)?.get('[]')?.value ?? 0
  const observedAt = Math.max(Date.now(), previous + 1)
  gauges.set(metric, new Map([['[]', { labels: {}, value: observedAt }]]))
  writeLog({ ...fields, correlationId, observedAt, outcome: 'verification_delivery' })
}

export function recordTrackingEventAccepted() {
  increment(counters, 'shiphub_tracking_events_accepted_total')
}

export function recordHttpError(service, method, status) {
  if (status >= 500) recordOperationFailure()
  increment(counters, 'shiphub_http_errors_total', { service, method, status: String(status) })
}

export function recordHttpRequest(service, method, status) {
  increment(counters, 'shiphub_http_requests_total', { service, method, status: String(status) })
}

export function recordCacheResult(result) {
  increment(counters, `shiphub_rate_cache_${result === 'hit' ? 'hits' : 'misses'}_total`)
}

export function observeWebhookDuration(seconds) {
  observeDuration('shiphub_carrier_webhook_processing_duration_seconds', seconds)
}

export function observeHttpDuration(service, seconds) {
  observeDuration('shiphub_http_request_duration_seconds', seconds, { service })
}

export function recordMapplsLookup(outcome, seconds) {
  if (seconds === undefined) {
    increment(counters, 'shiphub_mappls_rejected_total', { outcome })
    return
  }
  increment(counters, 'shiphub_mappls_requests_total', { outcome })
  observeDuration('shiphub_mappls_request_duration_seconds', seconds)
}

export function setMapplsMonthlyUsage(used, limit) {
  gauges.set('shiphub_mappls_monthly_usage_ratio', new Map([['[]', { labels: {}, value: used / limit }]]))
}

export function observeBulkJob(kind, mode, seconds) {
  observeDuration('shiphub_bulk_job_duration_seconds', seconds, { kind, mode })
}

export function recordBulkRow(kind, state) {
  increment(counters, 'shiphub_bulk_rows_total', { kind, state })
}

export function recordCarrierAvailability(reason) {
  increment(counters, 'shiphub_carrier_availability_failures_total', { reason })
}

export function recordOutboundWebhook(state) {
  increment(counters, 'shiphub_outbound_webhook_attempts_total', { state })
}

function observeDuration(name, seconds, labels = {}) {
  const metric = histograms.get(name) ?? new Map()
  const key = labelKey(labels)
  const sample = metric.get(key) ?? { labels, count: 0, sum: 0, buckets: histogramBuckets.map(() => 0) }
  sample.count += 1
  sample.sum += seconds
  histogramBuckets.forEach((boundary, index) => {
    if (seconds <= boundary) sample.buckets[index] += 1
  })
  metric.set(key, sample)
  histograms.set(name, metric)
}

export function setQueueDepth(queue, visible, inFlight = 0) {
  gauges.set('shiphub_sqs_queue_messages', gauges.get('shiphub_sqs_queue_messages') ?? new Map())
  const values = gauges.get('shiphub_sqs_queue_messages')
  values.set(labelKey({ queue, state: 'visible' }), { labels: { queue, state: 'visible' }, value: visible })
  values.set(labelKey({ queue, state: 'in_flight' }), { labels: { queue, state: 'in_flight' }, value: inFlight })
}

function recordCounterBaselines(service) {
  const names = ['shiphub_operation_failures_total']
  if (service === 'order-service') names.push('shiphub_order_creations_total', 'shiphub_labels_total')
  for (const name of names) {
    if (!counters.has(name)) increment(counters, name, {}, 0)
  }
}

function escapeHelp(value) {
  return value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n')
}

export function renderMetrics(service, ready) {
  const projectionLag = oldestProjectionEvent === null ? 0 : Math.max(0, (Date.now() - oldestProjectionEvent) / 1000)
  const searchLag = oldestSearchEvent === null ? 0 : Math.max(0, (Date.now() - oldestSearchEvent) / 1000)
  const lines = [
    '# HELP shiphub_projection_lag_seconds Age of the oldest pending order dashboard change in seconds.',
    '# TYPE shiphub_projection_lag_seconds gauge',
    `shiphub_projection_lag_seconds ${projectionLag}`,
    '# HELP shiphub_search_index_lag_seconds Age of the oldest pending order search change in seconds.',
    '# TYPE shiphub_search_index_lag_seconds gauge',
    `shiphub_search_index_lag_seconds ${searchLag}`,
  ]
  if (typeof ready === 'boolean') {
    lines.push('# TYPE shiphub_ready_tasks gauge', `shiphub_ready_tasks ${Number(ready)}`)
  }
  if (service) recordCounterBaselines(service)
  const counterHelp = {
    shiphub_labels_total: 'Labels successfully created.',
    shiphub_operation_failures_total: 'Server errors or failed asynchronous delivery operations.',
    shiphub_order_creations_total: 'Orders successfully created.',
    shiphub_tracking_events_accepted_total: 'Carrier tracking events accepted into SQS.',
    shiphub_http_errors_total: 'HTTP requests that completed with an error status.',
    shiphub_http_requests_total: 'HTTP requests completed.',
    shiphub_rate_cache_hits_total: 'Rate-shopping responses served from Redis.',
    shiphub_rate_cache_misses_total: 'Rate-shopping requests that called carrier services.',
    shiphub_mappls_requests_total: 'Mappls requests by outcome.',
    shiphub_mappls_rejected_total: 'Mappls searches stopped before calling the provider.',
  }
  for (const [name, series] of counters) {
    lines.push(`# HELP ${name} ${escapeHelp(counterHelp[name] ?? name)}`, `# TYPE ${name} counter`)
    for (const { labels, value } of series.values()) lines.push(`${name}${labelsText(labels)} ${value}`)
  }
  const gaugeHelp = {
    shiphub_sqs_queue_messages: 'Current queue message counts by queue state.',
    shiphub_verification_completed_at_milliseconds: 'Timestamp of the last verification delivery in milliseconds.',
    shiphub_mappls_monthly_usage_ratio: 'Fraction of the ShipHub Mappls monthly request budget last observed by this process.',
  }
  for (const [name, series] of gauges) {
    lines.push(`# HELP ${name} ${gaugeHelp[name] ?? name}`, `# TYPE ${name} gauge`)
    for (const { labels, value } of series.values()) lines.push(`${name}${labelsText(labels)} ${value}`)
  }
  for (const [name, series] of histograms) {
    lines.push(`# HELP ${name} Processing duration in seconds.`, `# TYPE ${name} histogram`)
    for (const { labels, count, sum, buckets } of series.values()) {
      histogramBuckets.forEach((boundary, index) => lines.push(`${name}_bucket${labelsText({ ...labels, le: boundary })} ${buckets[index]}`))
      lines.push(`${name}_bucket${labelsText({ ...labels, le: '+Inf' })} ${count}`)
      lines.push(`${name}_sum${labelsText(labels)} ${sum}`)
      lines.push(`${name}_count${labelsText(labels)} ${count}`)
    }
  }
  return `${lines.join('\n')}\n`
}
