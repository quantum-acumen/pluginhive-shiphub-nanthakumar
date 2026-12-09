export function classifyTrackingFailure(error) {
  const status = Number(error?.status)
  if (Number.isInteger(status) && status >= 400 && status < 500) return 'permanent'
  return 'retryable'
}
