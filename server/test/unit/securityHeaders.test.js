import request from 'supertest'
import { createApp } from '../../app.js'

test('enforces Helmet headers for HTTPS and permits same-origin secure sockets', async () => {
  const app = createApp({ authService: {}, clientOrigin: 'https://shiphub.example.test' })
  const { headers } = await request(app).get('/health/live').expect(200)

  expect(headers['content-security-policy']).toContain("script-src 'self'")
  expect(headers['content-security-policy']).toContain("script-src-attr 'none'")
  expect(headers['content-security-policy']).toContain("connect-src 'self' wss://shiphub.example.test")
  expect(headers['content-security-policy']).toContain('upgrade-insecure-requests')
  expect(headers['strict-transport-security']).toMatch(/^max-age=\d+/)
  expect(headers['x-content-type-options']).toBe('nosniff')
})

test('allows local HTTP and its development WebSocket origin', async () => {
  const { headers } = await request(createApp({ authService: {} })).get('/health/live').expect(200)

  expect(headers['content-security-policy']).toContain("connect-src 'self' ws://localhost:5173")
  expect(headers['content-security-policy']).not.toContain('upgrade-insecure-requests')
  expect(headers['strict-transport-security']).toBeUndefined()
})
