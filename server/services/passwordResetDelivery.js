export function createPasswordResetDelivery({ endpoint, key, clientOrigin }) {
  if (!endpoint && !key) return undefined
  if (!endpoint || !key) throw new Error('Configure both password reset email settings.')
  const url = new URL(endpoint)
  const frontend = new URL(clientOrigin)
  if (url.protocol !== 'https:' || url.username || url.password ||
      (frontend.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(frontend.hostname))) {
    throw new Error('Password reset email delivery requires an HTTPS endpoint and frontend origin.')
  }
  return async ({ email, token, requestId, deliveryId }) => {
    const link = new URL(frontend)
    if (token) link.hash = `/reset-password/${token}`
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'Idempotency-Key': deliveryId },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({
        to: email,
        subject: token ? 'ShipHub password reset approved' : 'ShipHub password reset request declined',
        text: token ? `An administrator approved your ShipHub password reset. Open this link within 30 minutes: ${link}`
          : 'An administrator declined your ShipHub password reset request. Contact your ShipHub administrator for assistance.',
        requestId,
      }),
    })
    await response.body?.cancel()
    if (!response.ok) throw new Error('Password reset email service rejected the request.')
  }
}
