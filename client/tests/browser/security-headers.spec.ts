import react from '@vitejs/plugin-react'
import { expect, test } from '@playwright/test'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'vite'
import { createApp } from '../../../server/app.js'
import { attachSocketServer, emitShipmentStatus } from '../../../server/realtime.js'
import { order, shipment } from '../shippingFixtures'

test('Helmet allows the built dashboard, encrypted login, and live shipment refreshes', async ({ page }) => {
  test.setTimeout(45_000)
  const output = await mkdtemp(join(tmpdir(), 'shiphub-helmet-browser-'))
  const server = createServer()
  let io: ReturnType<typeof attachSocketServer> | undefined
  try {
    await build({
      configFile: false,
      envDir: false,
      define: { 'import.meta.env.VITE_API_BASE_URL': '""' },
      plugins: [react()],
      build: { outDir: output },
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const user = { id: 'user-1', role: 'seller', sellerId: order.sellerId, name: 'Test Seller', email: 'seller@example.test' }
    const authService = {
      async login(credentials: { email: string; password: string }) {
        expect(credentials).toEqual({ email: user.email, password: 'fixture-password' })
        return { user, token: 'fixture-session' }
      },
      async authenticate(authorization: string) {
        expect(authorization).toBe('Bearer fixture-session')
        return user
      },
    }
    server.on('request', createApp({ authService, clientOrigin: origin, clientBuildDirectory: output }))
    io = attachSocketServer(server, { clientOrigin: origin, authService })

    let currentOrder = order
    let currentShipment = shipment
    await page.route('**/graphql', (route) => route.fulfill({ json: { data: { order: currentOrder } } }))
    await page.route(`**/api/v1/orders/${order.id}/shipment`, (route) => route.fulfill({ json: currentShipment }))
    let dashboardReads = 0
    let rows = [{ ...order, orderStatus: order.status, shipmentStatus: null as string | null }]
    await page.route(/\/api\/v1\/dashboard\/orders\?/, async (route) => {
      dashboardReads += 1
      await route.fulfill({ json: {
        data: rows,
        pagination: { page: 1, pageSize: 10, totalRecords: rows.length, totalPages: 1 },
      } })
    })
    const response = await page.goto(origin)
    expect(response?.headers()['content-security-policy']).toContain("script-src 'self'")
    expect(response?.headers()['x-content-type-options']).toBe('nosniff')
    await page.getByLabel('Email').fill(user.email)
    await page.getByLabel('Password').fill('fixture-password')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByRole('link', { name: order.orderNumber })).toBeVisible()
    await expect(page.getByAltText('Live updates connected')).toBeVisible()

    const initialReads = dashboardReads
    rows = [{ ...rows[0], shipmentStatus: 'PickedUp' }]
    emitShipmentStatus(io, { sellerId: order.sellerId, orderId: order.id, shipmentStatus: 'PickedUp' })
    await expect(page.getByRole('cell', { name: 'Picked Up' })).toBeVisible({ timeout: 3000 })
    expect(dashboardReads).toBeGreaterThan(initialReads)

    await page.getByRole('link', { name: order.orderNumber }).click()
    await expect(page.getByRole('heading', { name: 'Order details' })).toBeVisible()
    await expect(page.getByText(shipment.trackingNumber, { exact: true })).toBeVisible()
    currentOrder = { ...order, status: 'In Transit' }
    currentShipment = { ...shipment, status: 'OutForDelivery' }
    emitShipmentStatus(io, { sellerId: order.sellerId, orderId: order.id, shipmentStatus: 'OutForDelivery', eventId: 'out-for-delivery' })
    await expect(page.getByText('Out For Delivery', { exact: false })).toBeVisible({ timeout: 3000 })
    await page.getByRole('button', { name: 'All orders' }).click()

    io.disconnectSockets(true)
    await expect(page.getByAltText('Live updates disconnected')).toBeVisible()
    rows = [{ ...rows[0], shipmentStatus: 'Delivered' }]
    await expect(page.getByRole('cell', { name: 'Delivered' })).toBeVisible({ timeout: 7000 })
    await expect(page.getByAltText('Live updates connected')).toBeVisible({ timeout: 8000 })
  } finally {
    await page.close()
    if (io) await new Promise<void>((resolve) => io!.close(() => resolve()))
    else if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(output, { recursive: true, force: true })
  }
})
