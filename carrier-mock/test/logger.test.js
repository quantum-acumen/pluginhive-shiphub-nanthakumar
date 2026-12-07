import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { configureLogger, logger } from '../logger.js'

describe('logger redaction', () => {
  it('redacts configured secrets, bearer tokens and admin/api key fields', () => {
    const adminKey = 'admin-key-admin-key-admin-key-admin-0002'
    configureLogger('info', [adminKey])
    const info = mock.method(console, 'info', () => {})
    logger.info(`header was ${adminKey}`, { adminKey: 'x', apiKey: 'y', 'x-admin-key': 'z', ok: 'visible' }, 'Bearer abc.def')
    const output = JSON.stringify(info.mock.calls[0].arguments)
    info.mock.restore()
    configureLogger('silent', [])
    assert.equal(output.includes(adminKey), false)
    assert.equal(output.includes('abc.def'), false)
    assert.match(output, /visible/)
    assert.equal((output.match(/\[REDACTED\]/g) ?? []).length, 5)
  })
})
