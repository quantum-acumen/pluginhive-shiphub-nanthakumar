import { injectTrace } from '../../observability/tracing.js'

export const dashboardEventFields = {
  dashboardRevision: Number,
  dashboardPending: Boolean,
  dashboardChangedAt: Date,
  dashboardEvent: String,
  dashboardTrace: { traceparent: String, tracestate: String },
}

export function dashboardEvent(type) {
  const { traceparent, tracestate } = injectTrace({})
  return {
    dashboardPending: true,
    dashboardChangedAt: new Date(),
    dashboardEvent: type,
    dashboardTrace: { traceparent, tracestate },
  }
}

export function withDashboardEvent(type, update) {
  return {
    ...update,
    $set: { ...update.$set, ...dashboardEvent(type) },
    $inc: { ...update.$inc, dashboardRevision: 1 },
  }
}
