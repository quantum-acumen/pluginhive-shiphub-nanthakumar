import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import type { ShippingOrder, ShippingShipment } from '../../src/types/order'
import { order, rate, shipment } from '../shippingFixtures'

const seller = { id: order.sellerId, name: 'Test Seller', email: 'seller@example.test', isActive: true }
const product = { id: 'product-1', name: 'Shipping box', category: 'Packaging' }
const password = 'fixture-password'
const token = 'fixture-session'

async function mockShippingApi(page: Page, role: 'admin' | 'seller') {
  const email = `${role}@example.test`
  let createdOrder: ShippingOrder | null = null
  let createdShipment: ShippingShipment | null = null
  const pagination = () => ({ page: 1, pageSize: 10, totalRecords: createdOrder ? 1 : 0, totalPages: createdOrder ? 1 : 0 })

  await page.routeWebSocket('**/socket.io/**', (socket) => socket.close())
  await page.route(/\/(api\/v1\/|graphql$)/, async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()
    const json = (body: unknown, status = 200) => route.fulfill({ json: body, status })

    if (method === 'POST' && path === '/api/v1/auth/login') {
      expect(request.postDataJSON()).toMatchObject({ email, encryptedPassword: expect.any(String), sentAt: expect.any(Number) })
      expect(request.postData()).not.toContain(password)
      return json({ token, user: { id: 'user-1', role, email, name: role === 'admin' ? 'Test Admin' : seller.name,
        sellerId: role === 'seller' ? seller.id : null } })
    }

    expect(request.headers().authorization).toBe(`Bearer ${token}`)
    if (method === 'GET' && path === '/api/v1/features') return json({ bulkJobs: true, outboundWebhooks: false })
    if (method === 'GET' && path === '/api/v1/search/orders') {
      const params = new URL(request.url()).searchParams
      expect(Object.fromEntries(params)).toMatchObject({ status: 'Pending', source: 'manual', shipmentStatus: 'LabelCreated', page: '1' })
      return json({ data: [], pagination: { page: 1, limit: 10, totalRecords: 0, totalPages: 0 } })
    }
    if (method === 'GET' && path === '/api/v1/products') return json({ data: [product] })
    if (method === 'GET' && path === '/api/v1/dashboard/orders') {
      const data = createdOrder ? [{ ...createdOrder, orderStatus: createdOrder.status }] : []
      return json({ data, pagination: pagination() })
    }
    if (method === 'POST' && path === '/graphql') {
      const { query, variables } = request.postDataJSON()
      if (query.startsWith('query Sellers')) return json({ data: { sellers: [seller] } })
      if (query.startsWith('query Orders')) {
        return json({ data: { orders: { data: createdOrder ? [createdOrder] : [], pagination: pagination() } } })
      }
      if (query.startsWith('mutation CreateOrder')) {
        expect(variables.idempotencyKey).toMatch(/^[\da-f-]{36}$/i)
        expect(variables.sellerId).toBe(role === 'admin' ? seller.id : undefined)
        expect(variables.input).toMatchObject({
          customerName: order.customerName, productId: product.id, origin: order.origin, destination: order.destination,
        })
        createdOrder = { ...order, ...variables.input }
        return json({ data: { createOrder: createdOrder } })
      }
      if (query.startsWith('query Order(')) {
        expect(variables.id).toBe(order.id)
        return json({ data: { order: createdOrder } })
      }
    }

    const orderPath = `/api/v1/orders/${order.id}`
    if (method === 'GET' && path === `${orderPath}/shipment`) return json(createdShipment)
    if (createdOrder && method === 'POST' && path === `${orderPath}/rates`) return json({ data: [rate] })
    if (createdOrder && method === 'POST' && path === `${orderPath}/rate`) {
      expect(request.postDataJSON()).toMatchObject({ rateId: rate.rateId })
      createdOrder = { ...createdOrder, selectedRate: rate }
      return json(createdOrder)
    }
    if (createdOrder?.selectedRate && method === 'POST' && path === `${orderPath}/shipments/labels`) {
      expect(request.postDataJSON()).toEqual({ sellerId: seller.id })
      createdShipment = shipment
      createdOrder = { ...createdOrder, shippingLabelGenerated: true }
      return json(createdShipment, 201)
    }

    throw new Error(`Unexpected request: ${method} ${path}`)
  })
}

async function fillAddress(group: Locator, name: string, city: string, postalCode: string) {
  await group.getByRole('textbox', { name: 'Name', exact: true }).fill(name)
  await group.getByLabel('Country code').fill('US')
  await group.getByLabel('Street address').fill('10 Main Street')
  await group.getByRole('textbox', { name: 'City', exact: true }).fill(city)
  await group.getByLabel('State or province').fill('TX')
  await group.getByLabel('Postal code').fill(postalCode)
}

for (const role of ['seller', 'admin'] as const) {
  test(`${role} can sign in, create an order, and generate a printable label`, async ({ page }) => {
    if (role === 'seller') {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.emulateMedia({ colorScheme: 'dark' })
    }
    let productReads = 0
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/v1/products') productReads++
    })
    await mockShippingApi(page, role)
    await page.goto('/')
    await page.getByLabel('Email').fill(`${role}@example.test`)
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Sign in' }).click()

    await page.getByRole('button', { name: 'Create order', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Check service availability' })).toHaveCount(0)
    if (role === 'admin') await expect(page.getByRole('combobox', { name: 'Seller', exact: true })).toHaveValue(seller.id)
    await page.getByRole('combobox', { name: 'Product', exact: true }).selectOption(product.id)
    await page.getByLabel('Customer name').fill(order.customerName)
    await page.getByLabel('Shipment date').fill(order.shipmentDate)
    await page.getByLabel('Estimated delivery').fill(order.estimatedDelivery)
    await fillAddress(page.getByRole('group', { name: 'Ship From (Sender)' }), 'Fixture Warehouse', order.origin, '78701')
    await fillAddress(page.getByRole('group', { name: 'Ship To (Receiver)' }), order.customerName, order.destination, '75201')
    await page.getByRole('button', { name: 'Create order', exact: true }).click()

    const orderLink = page.getByRole('link', { name: order.orderNumber })
    await expect(orderLink).toBeVisible()
    const filterToggle = page.getByRole('button', { name: 'Filters', exact: true })
    const filterPanel = page.getByRole('form', { name: 'Order filters' })
    await expect(page.getByRole('searchbox')).toHaveCSS('background-color', 'rgb(255, 255, 255)')
    await expect(filterToggle).toHaveAttribute('aria-expanded', 'false')
    await filterToggle.click()
    await expect(filterPanel).toBeVisible()
    await expect(filterToggle).toHaveAttribute('aria-expanded', 'true')
    await page.getByRole('combobox', { name: 'Order status', exact: true }).selectOption('Pending')
    await page.getByRole('combobox', { name: 'Shipment status', exact: true }).selectOption('LabelCreated')
    await page.getByRole('combobox', { name: 'Order source', exact: true }).selectOption('manual')
    await expect(orderLink).toBeVisible()
    await page.getByRole('button', { name: 'Apply Filters' }).click()
    await expect(page.getByRole('button', { name: 'Filters 3' })).toBeVisible()
    await expect(orderLink).toHaveCount(0)
    await page.getByRole('button', { name: 'Filters 3' }).click()
    await page.getByRole('button', { name: 'Reset filters' }).click()
    await expect(page.getByRole('button', { name: 'Filters', exact: true })).toBeVisible()
    await orderLink.click()
    const management = page.getByRole('region', { name: 'Order management' })
    await expect(management).toHaveCSS('background-color', 'rgb(255, 255, 255)')
    await expect(management.getByText('Assigned seller')).toBeVisible()
    await expect(management.getByText(seller.name)).toBeVisible()
    await expect(management.getByRole('button', { name: 'Edit order' })).toHaveAttribute('title', 'Edit order')
    if (role === 'admin') await expect(page.getByRole('button', { name: 'Delete order' })).toBeEnabled()
    else await expect(page.getByRole('button', { name: 'Delete order' })).toHaveCount(0)
    await page.getByRole('button', { name: 'Compare rates' }).click()
    await page.getByRole('button', { name: 'Select', exact: true }).click()

    const popupPromise = page.waitForEvent('popup')
    await page.getByRole('button', { name: 'Generate shipping label' }).click()
    const popup = await popupPromise
    await expect(popup.getByRole('heading', { name: 'Shipping label' })).toBeVisible()
    await expect(popup.getByText(shipment.trackingNumber, { exact: true })).toBeVisible()
    await expect(popup.getByRole('button', { name: 'Print label' })).toBeVisible()
    await popup.evaluate(() => { window.print = () => { document.body.dataset.printed = 'true' } })
    await popup.getByRole('button', { name: 'Print label' }).click()
    await expect(popup.locator('body')).toHaveAttribute('data-printed', 'true')
    await expect(page.getByRole('button', { name: 'Open printable label' })).toBeVisible()
    expect(productReads).toBe(1)
    await expect(page.getByRole('button', { name: 'Edit order' })).toBeDisabled()
    await expect(page.getByText('Order is locked', { exact: true })).toBeVisible()
  })
}

test('seller carrier cards load only their page data', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.clock.install()
  await mockShippingApi(page, 'seller')
  const carrierPath = '/api/v1/carriers/permitted'
  const availabilityPath = '/api/v1/service-availability'
  const counts = new Map<string, number>()
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    counts.set(path, (counts.get(path) ?? 0) + 1)
  })

  const carriers = [
    { id: 'coastal', name: 'Coastal Cargo', code: 'coastal', isActive: true, hasRateIntegration: true,
      services: [{ id: 'standard', name: 'Standard', minimumDeliveryDays: 3, maximumDeliveryDays: 5, maximumWeightKg: 25, currencies: ['USD'] }] },
    { id: 'express', name: 'Mock Express', code: 'mock', isActive: true, hasRateIntegration: false, services: [] },
  ]
  let permittedRequests = 0
  let resolveFirstRequest!: () => void
  const firstRequest = new Promise<void>((resolve) => { resolveFirstRequest = resolve })
  await page.route(`**${carrierPath}`, async (route) => {
    expect(route.request().headers().authorization).toBe(`Bearer ${token}`)
    if (++permittedRequests === 1) {
      await firstRequest
      return route.fulfill({ status: 500, json: {} })
    }
    return route.fulfill({ json: { data: permittedRequests === 2 ? carriers : [] } })
  })
  await page.goto('/')
  await page.getByLabel('Email').fill('seller@example.test')
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByText('No shipping orders yet.')).toBeVisible()
  const orderReads = counts.get('/api/v1/dashboard/orders')
  await page.getByRole('button', { name: 'Carriers', exact: true }).click()
  await expect(page.getByText('Loading carriers…')).toBeVisible()
  resolveFirstRequest()
  await expect(page.getByRole('alert')).toBeVisible()
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByText('2 assigned carriers')).toBeVisible()
  await expect(page.getByRole('button', { name: /add carrier|edit carrier|configure rates/i })).toHaveCount(0)

  await page.getByRole('searchbox', { name: 'Search carriers' }).fill('coastal')
  await expect(page.getByRole('heading', { name: 'Mock Express' })).toHaveCount(0)
  await page.getByText('View services', { exact: true }).click()
  const table = page.getByRole('table', { name: 'Coastal Cargo services' })
  await expect(table.getByRole('row', { name: /Standard.*3–5 days.*25 kg.*USD/ })).toBeVisible()

  await expect(page.getByText('Check domestic service availability', { exact: true })).toHaveCount(0)
  await expect(page.getByText('Active', { exact: true })).toBeVisible()

  await page.clock.runFor(3500)
  expect(counts.get('/api/v1/dashboard/orders')).toBe(orderReads)
  expect(counts.get('/api/v1/products') ?? 0).toBe(0)
  expect(counts.get('/api/v1/features')).toBe(1)
  expect(counts.get(carrierPath)).toBe(2)
  expect(counts.get(availabilityPath) ?? 0).toBe(0)

  await page.getByRole('button', { name: 'Orders', exact: true }).click()
  await expect(page.getByText('No shipping orders yet.')).toBeVisible()
  await page.getByRole('button', { name: 'Carriers', exact: true }).click()
  await expect(page.getByText('No active carriers are assigned to your account.', { exact: false })).toBeVisible()
  expect(counts.get(carrierPath)).toBe(3)
})
