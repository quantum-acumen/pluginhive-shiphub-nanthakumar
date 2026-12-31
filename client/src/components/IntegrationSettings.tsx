import IconButton from './common/IconButton'
import { useEffect, useState } from 'react'
import { request } from '../api/request'
import { errorMessage } from '../utils/errorHandler'
import Modal from './common/Modal'
import ErrorMessage from './common/ErrorMessage'

const root = '/api/v1/integrations'
const scopes = ['orders:read', 'orders:write']
const eventTypes = ['order.created', 'label.generated', 'shipment.status_updated', 'shipment.delivered', 'shipment.cancelled']

interface Key {
  id: string
  name: string
  prefix: string
  scopes: string[]
  expiresAt: string
  lastUsedAt?: string
  revokedAt?: string
}

interface Webhook {
  _id: string
  url: string
  events: string[]
}

interface Delivery {
  _id: string
  event: { type: string; id: string }
  state: string
  attempts: number
  httpStatus?: number
}

export default function IntegrationSettings({ onClose, webhookEnabled }: { onClose: () => void; webhookEnabled: boolean }) {
  const [keys, setKeys] = useState<Key[]>([])
  const [webhooks, setWebhooks] = useState<Webhook[]>([])
  const [history, setHistory] = useState<Delivery[]>()
  const [credential, setCredential] = useState<{ label: string; value: string }>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [armed, setArmed] = useState<{ id: string; action: 'rotate' | 'revoke' | 'remove' }>()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const nextExpiry = Math.min(...keys.filter((key) => !key.revokedAt)
      .map((key) => Date.parse(key.expiresAt)).filter((expiresAt) => expiresAt > now))
    if (!Number.isFinite(nextExpiry)) return
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(2_147_483_647, Math.max(0, nextExpiry - Date.now())))
    return () => window.clearTimeout(timer)
  }, [keys, now])
  const refresh = async () => Promise.all([
    request<Key[]>(root + '/keys').then(setKeys),
    webhookEnabled ? request<Webhook[]>(root + '/webhooks').then(setWebhooks) : undefined,
  ])

  async function perform(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await action() }
    catch (cause) { setError(errorMessage(cause, 'Could not update integration settings.')) }
    finally { setBusy(false) }
  }

  useEffect(() => {
    let current = true
    Promise.all([request<Key[]>(root + '/keys'), webhookEnabled ? request<Webhook[]>(root + '/webhooks') : []])
      .then(([keys, hooks]) => { if (current) { setKeys(keys); setWebhooks(hooks) } })
      .catch((cause: unknown) => { if (current) setError(errorMessage(cause, 'Could not load integration settings.')) })
      .finally(() => { if (current) setBusy(false) })
    return () => { current = false }
  }, [webhookEnabled])

  return (
    <Modal titleId="integration-title" onClose={onClose}>
      <div className="rate-dialog-header">
        <h2 id="integration-title">Integration settings</h2>
        <button type="button" className="secondary-button" onClick={onClose}>Close</button>
      </div>
      <p><a href="/openapi.yml" target="_blank" rel="noreferrer">Public API specification</a></p>
      {error && <ErrorMessage message={error} />}
      {credential && <div className="message">
        <label>{credential.label}. Copy it now. <input type="text" readOnly value={credential.value} onFocus={(event) => event.currentTarget.select()} /></label>
        <button type="button" className="secondary-button" onClick={() => setCredential(undefined)}>Dismiss</button>
      </div>}
      <form className="order-create-form" onSubmit={(event) => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        void perform(async () => {
          const result = await request<{ key: string }>(root + '/keys', {
            method: 'POST', body: JSON.stringify({ name: data.get('name'), expiresInDays: Number(data.get('expiry')), scopes: data.getAll('scope') }),
          })
          setCredential({ label: 'API key', value: result.key })
          await refresh()
        })
      }}>
        <h3>API keys</h3>
        <label>Name <input name="name" required maxLength={80} /></label>
        <label>Expires in days <input name="expiry" type="number" min={1} max={365} defaultValue={90} required /></label>
        <fieldset><legend>Permissions</legend>
          {scopes.map((scope) => <label key={scope}><input type="checkbox" name="scope" value={scope} /> {scope}</label>)}
        </fieldset>
        <button type="submit" className="create-button" disabled={busy}>Create key</button>
      </form>
      <ul>{keys.map((key) => {
        const expired = Date.parse(key.expiresAt) <= now
        return <li key={key.id}>{key.name} · {key.prefix}… · {key.scopes.join(', ')} · {key.revokedAt ? 'Revoked' : expired ? 'Expired' : 'Expires ' + new Date(key.expiresAt).toLocaleDateString()}
          {key.lastUsedAt && <span> · Last used {new Date(key.lastUsedAt).toLocaleString()}</span>}
          {!key.revokedAt && !expired && <>
            <button type="button" className="secondary-button" disabled={busy} onClick={() => setArmed({ id: key.id, action: 'rotate' })}>Rotate</button>
            <button type="button" className="secondary-button" disabled={busy} onClick={() => setArmed({ id: key.id, action: 'revoke' })}>Revoke</button>
          </>}
        </li>
      })}</ul>
      {webhookEnabled && <>
        <form className="order-create-form" onSubmit={(event) => {
          event.preventDefault()
          const data = new FormData(event.currentTarget)
          void perform(async () => {
            const result = await request<{ secret: string }>(root + '/webhooks', {
              method: 'POST', body: JSON.stringify({ url: data.get('url'), events: data.getAll('event') }),
            })
            setCredential({ label: 'Webhook signing secret', value: result.secret })
            await refresh()
          })
        }}>
          <h3>Outbound webhooks</h3>
          <label>HTTPS endpoint <input name="url" type="url" required maxLength={1000} /></label>
          <fieldset><legend>Events</legend>
            {eventTypes.map((type) => <label key={type}><input type="checkbox" name="event" value={type} /> {type}</label>)}
          </fieldset>
          <button type="submit" className="create-button" disabled={busy}>Add webhook</button>
        </form>
        <ul>{webhooks.map((hook) => <li key={hook._id}>{hook.url} · {hook.events.join(', ')}
          <button type="button" className="secondary-button" disabled={busy} onClick={() => void perform(async () => {
            setHistory(await request<Delivery[]>(`${root}/webhooks/${hook._id}/deliveries`))
          })}>Delivery history</button>
          <IconButton icon="trash" label={`Delete webhook ${hook.url}`} disabled={busy}
            onClick={() => setArmed({ id: hook._id, action: 'remove' })} />
        </li>)}</ul>
        {history && <section aria-label="Webhook delivery history">
          <h3>Delivery history</h3>
          {history.length ? <ul>{history.map(({ _id, event, state, attempts, httpStatus }) =>
            <li key={_id}>{event.type} · {event.id} · {state} · {attempts} attempts{httpStatus ? ` · HTTP ${httpStatus}` : ''}</li>)}</ul>
            : <p>No deliveries yet.</p>}
        </section>}
      </>}
      {armed && <div className="message" role="status">
        <p>{armed.action === 'rotate' ? 'The current key will stop working immediately.' : armed.action === 'revoke' ? 'This API key will lose access immediately.' : 'Future deliveries to this endpoint will stop.'}</p>
        <button type="button" className="secondary-button" disabled={busy} onClick={() => setArmed(undefined)}>Cancel</button>
        <button type="button" className="create-button" disabled={busy} onClick={() => void perform(async () => {
          if (armed.action === 'rotate') {
            const result = await request<{ key: string }>(`${root}/keys/${armed.id}/rotate`, { method: 'POST' })
            setCredential({ label: 'Rotated API key', value: result.key })
          } else {
            await request<void>(`${root}/${armed.action === 'remove' ? 'webhooks' : 'keys'}/${armed.id}`, { method: 'DELETE' })
          }
          setArmed(undefined)
          await refresh()
        })}>Confirm</button>
      </div>}
    </Modal>
  )
}
