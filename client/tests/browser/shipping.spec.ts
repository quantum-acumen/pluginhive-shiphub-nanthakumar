import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import type { ShippingOrder, ShippingShipment } from '../../src/types/order'
import { order, rate, shipment } from '../shippingFixtures'

const seller = { id: order.sellerId, name: 'Test Seller', email: 'seller@example.test', isActive: true }
const product = { id: 'product-1', name: 'Shipping box', category: 'Packaging' }
const password = 'fixture-password'
const token = 'fixture-session'

async function mockShippingApi(page: Page, role: 'admin' | 'seller', expectedInput: Partial<ShippingOrder> = {}, failFirstCreate = false) {
  const email = `${role}@example.test`
  let createdOrder: ShippingOrder | null = null
  let createdShipment: ShippingShipment | null = null
  let failedCreateKey: string | undefined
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
          customerName: order.customerName, productId: product.id, origin: order.origin, destination: order.destination, ...expectedInput,
        })
        if (failFirstCreate && !failedCreateKey) {
          failedCreateKey = variables.idempotencyKey
          return json({ errors: [{ extensions: {} }] })
        }
        if (failedCreateKey) expect(variables.idempotencyKey).toBe(failedCreateKey)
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
  await group.getByLabel('Address line 1').fill('10 Main Street')
  await group.getByRole('textbox', { name: 'City', exact: true }).fill(city)
  await group.getByLabel('State or province').fill('TX')
  await group.getByLabel('Postal code').fill(postalCode)
}

test('fills an Indian address from Mappls, keeps line 2 and submits a manual address when quota is exhausted', async ({ page }) => {
  const from = { name: 'Sender', street: 'First Street', street2: 'Flat 4', countryCode: 'IN', postalCode: '221012',
    region: 'Uttar Pradesh', city: 'Varanasi' }
  const to = { name: 'Receiver', street: 'Second Street', countryCode: 'IN', postalCode: '600001', region: 'Tamil Nadu', city: 'Chennai' }
  await mockShippingApi(page, 'seller', { origin: from.city, destination: to.city, senderAddress: from, receiverAddress: to }, true)
  let calls = 0
  await page.route('**/api/v1/addresses/suggestions', (route) => {
    calls++
    expect(route.request().headers().authorization).toBe(`Bearer ${token}`)
    if (route.request().postDataJSON().query === 'First Street') {
      const { street, countryCode, postalCode, region, city } = from
      return route.fulfill({ json: { items: [
        { id: 'one', label: 'First Street', description: 'First Street, Varanasi', street, countryCode, postalCode, region, city },
      ] } })
    }
    return route.fulfill({ status: 429, json: { error: { code: 'ADDRESS_SEARCH_LIMITED' } } })
  })
  await page.goto('/')
  await page.getByLabel('Email').fill('seller@example.test')
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('button', { name: 'Create order', exact: true }).click()
  const modal = page.getByRole('dialog', { name: 'Create order' })
  await modal.getByRole('combobox', { name: 'Product', exact: true }).selectOption(product.id)
  await modal.getByLabel('Customer name').fill(order.customerName)
  const sender = modal.getByRole('group', { name: 'Ship From (Sender)' })
  const receiver = modal.getByRole('group', { name: 'Ship To (Receiver)' })
  for (const [group, address] of [[sender, from], [receiver, to]] as const) {
    await expect(group.getByLabel('Country code')).toHaveValue('IN')
    await group.getByRole('textbox', { name: 'Name', exact: true }).fill(address.name)
  }
  await sender.getByLabel('Address line 2 (optional)').fill(from.street2)
  const search = sender.getByRole('combobox', { name: 'Search Indian addresses' })
  await search.fill('First Street')
  await expect(sender.getByRole('option', { name: /First Street/ })).toBeVisible()
  await expect(sender.getByRole('link', { name: '© MAPPLS' })).toBeVisible()
  await search.press('ArrowDown')
  await search.press('Enter')
  await expect(sender.getByLabel('Address line 1')).toHaveValue(from.street)
  await expect(sender.getByLabel('Address line 2 (optional)')).toHaveValue(from.street2)
  await expect(sender.getByLabel('State or union territory')).toHaveValue(from.region)
  await expect(sender.getByLabel(/^City\b/)).toHaveValue(from.city)
  await expect(sender.getByLabel('PIN code')).toHaveValue(from.postalCode)
  await receiver.getByRole('combobox', { name: 'Search Indian addresses' }).fill('Second Street')
  await expect(receiver.getByRole('status')).toContainText('usage limit')
  await receiver.getByLabel('Address line 1').fill(to.street)
  await receiver.getByLabel('State or union territory').fill(to.region)
  await receiver.getByLabel(/^City\b/).fill(to.city)
  await receiver.getByLabel('PIN code').fill(to.postalCode)
  const submit = modal.getByRole('button', { name: 'Create order', exact: true })
  await submit.click()
  await expect(modal.getByRole('alert')).toBeVisible()
  await expect(sender.getByLabel(/^City\b/)).toHaveValue(from.city)
  await expect(receiver.getByLabel(/^City\b/)).toHaveValue(to.city)
  await submit.click()
  await expect(modal).toHaveCount(0)
  await expect(page.getByRole('link', { name: order.orderNumber })).toBeVisible()
  expect(calls).toBe(2)
})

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

    const launchCreate = page.getByRole('button', { name: 'Create order', exact: true })
    await launchCreate.click()
    const modal = page.getByRole('dialog', { name: 'Create order' })
    const submit = modal.getByRole('button', { name: 'Create order', exact: true })
    await expect(modal.getByRole('button', { name: 'Close', exact: true })).toBeFocused()
    await expect(page.locator('html')).toHaveCSS('overflow', 'hidden')
    if (role === 'seller') {
      const before = await submit.boundingBox()
      const scroll = await modal.evaluate((dialog) => {
        const body = dialog.querySelector('.creation-dialog-body')!
        body.scrollTop = body.scrollHeight
        return body.scrollTop
      })
      expect(scroll).toBeGreaterThan(0)
      expect((await submit.boundingBox())?.y).toBe(before?.y)
    }
    await expect(page.getByRole('button', { name: 'Check service availability' })).toHaveCount(0)
    if (role === 'admin') await expect(page.getByRole('combobox', { name: 'Seller', exact: true })).toHaveValue(seller.id)
    await page.getByRole('combobox', { name: 'Product', exact: true }).selectOption(product.id)
    await page.getByLabel('Customer name').fill(order.customerName)
    await page.getByLabel('Shipment date').fill(order.shipmentDate)
    await page.getByLabel('Estimated delivery').fill(order.estimatedDelivery)
    await fillAddress(page.getByRole('group', { name: 'Ship From (Sender)' }), 'Fixture Warehouse', order.origin, '78701')
    await fillAddress(page.getByRole('group', { name: 'Ship To (Receiver)' }), order.customerName, order.destination, '75201')
    await submit.click()
    await expect(modal).toHaveCount(0)
    await expect(launchCreate).toBeFocused()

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

test('seller creation preserves a rejected draft and refreshes the list on retry', async ({ page }) => {
  await mockShippingApi(page, 'admin')
  const carrier = { id: 'fixture-carrier', name: 'Fixture Carrier', isActive: true, hasRateIntegration: true }
  const createdSeller = { ...seller, id: 'new-seller', name: 'New Seller', email: 'new@example.test', address: 'First Street, Chennai',
    carrierIds: [carrier.id], businessCategories: ['Other'], otherBusinessCategory: 'Print supplies' }
  const pagination = { page: 1, pageSize: 10, totalPages: 1, totalRecords: 1 }
  let attempts = 0
  let release!: () => void
  const firstResponse = new Promise<void>((resolve) => { release = resolve })

  await page.route('**/api/v1/carriers', (route) => route.fulfill({ json: { data: [carrier] } }))
  await page.route('**/api/v1/sellers/business-categories', (route) => route.fulfill({ json: { data: ['Other'] } }))
  await page.route('**/api/v1/addresses/suggestions', (route) => route.fulfill({ json: { items: [
    { id: 'one', label: 'First Street', description: createdSeller.address, street: 'First Street',
      city: 'Chennai', region: 'Tamil Nadu', postalCode: '600001', countryCode: 'IN' },
  ] } }))
  await page.route(/\/api\/v1\/sellers(?:\?page=\d+)?$/, async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { data: attempts === 2 ? [createdSeller] : [], pagination } })
    }
    expect(route.request().postDataJSON()).toMatchObject({
      name: createdSeller.name, email: createdSeller.email, password, address: createdSeller.address,
      carrierIds: [carrier.id], businessCategories: ['Other'], otherBusinessCategory: 'Print supplies',
    })
    if (++attempts === 1) {
      await firstResponse
      return route.fulfill({ status: 409, json: { error: { code: 'CONFLICT' } } })
    }
    return route.fulfill({ status: 201, json: createdSeller })
  })

  await page.goto('/')
  await page.getByLabel('Email').fill('admin@example.test')
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('button', { name: 'Sellers', exact: true }).click()
  const opener = page.getByRole('button', { name: 'Create seller' })
  await opener.click()

  const modal = page.getByRole('dialog', { name: 'Create seller' })
  const submit = modal.getByRole('button', { name: 'Create seller' })
  await submit.click()
  await expect(modal.getByRole('alert')).toBeVisible()
  expect(attempts).toBe(0)
  await modal.getByLabel('Seller name').fill(createdSeller.name)
  await modal.getByLabel('Email').fill(createdSeller.email)
  await modal.getByLabel('Temporary password').fill(password)
  await modal.getByRole('combobox', { name: 'Search Indian addresses' }).fill('First Street')
  await modal.getByRole('option', { name: /First Street/ }).click()
  await expect(modal.getByLabel('Business address')).toHaveValue(createdSeller.address)
  await modal.getByLabel(carrier.name).check()
  await modal.getByLabel('Other', { exact: true }).check()
  await modal.getByLabel('Custom business category').fill('Print supplies')

  page.once('dialog', async (confirmation) => {
    expect(confirmation.message()).toBe('Discard your unsaved changes?')
    await confirmation.dismiss()
  })
  await page.keyboard.press('Escape')
  await expect(modal.getByLabel('Seller name')).toHaveValue(createdSeller.name)
  await submit.click()
  await expect(modal.getByRole('button', { name: 'Creating…' })).toBeDisabled()
  await expect(modal.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(modal).toBeVisible()
  release()
  await expect(modal.getByRole('alert')).toBeVisible()
  await expect(modal.getByLabel('Custom business category')).toHaveValue('Print supplies')
  await expect(modal.getByLabel(carrier.name)).toBeChecked()
  expect(attempts).toBe(1)
  await submit.click()
  await expect(modal).toHaveCount(0)
  await expect(page.getByRole('row', { name: /New Seller/ })).toBeVisible()
  await expect(page.getByText('Seller account created.', { exact: true })).toBeVisible()
  await expect(opener).toBeFocused()
  await opener.click()
  await expect(modal.getByLabel('Temporary password')).toHaveValue('')
  await modal.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(modal).toHaveCount(0)
})

test('carrier creation closes and leaves service and rate configuration available', async ({ page }) => {
  await mockShippingApi(page, 'admin')
  const carrier = { id: 'new-carrier', name: 'Fixture Courier', code: 'fixture', carrierCode: 'fixture',
    trackingUrlTemplate: 'https://carrier.example.test/{trackingNumber}', isActive: true, hasRateIntegration: false }
  const service = { id: 'new-service', name: 'Express', code: 'express', isActive: true }
  let created = false
  let serviceAdded = false
  await page.route(/\/api\/v1\/carriers(?:\?page=\d+)?$/, async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { data: created ? [carrier] : [],
        pagination: { page: 1, pageSize: 10, totalPages: 1, totalRecords: Number(created) } } })
    }
    expect(route.request().postDataJSON()).toMatchObject({
      name: carrier.name, code: carrier.code, trackingUrlTemplate: carrier.trackingUrlTemplate,
    })
    created = true
    return route.fulfill({ status: 201, json: carrier })
  })
  const carrierPath = `/api/v1/carriers/${carrier.id}`
  await page.route(`**${carrierPath}/services`, (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { data: serviceAdded ? [service] : [] } })
    expect(route.request().postDataJSON()).toMatchObject({ name: service.name, code: service.code })
    serviceAdded = true
    return route.fulfill({ status: 201, json: service })
  })
  await page.route(`**${carrierPath}/rate-card`, (route) => route.fulfill({ json: { data: { currency: 'INR' } } }))
  await page.route(`**${carrierPath}/rate-card/configurations`, (route) => route.fulfill({ json: { data: [], currencies: ['INR'] } }))

  await page.goto('/')
  await page.getByLabel('Email').fill('admin@example.test')
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('button', { name: 'Carriers', exact: true }).click()
  const opener = page.getByRole('button', { name: 'Add carrier', exact: true })
  await opener.click()
  const modal = page.getByRole('dialog', { name: 'Add carrier' })
  await modal.getByLabel('Carrier name').fill('Discard me')
  page.once('dialog', (confirmation) => confirmation.accept())
  await modal.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(modal).toHaveCount(0)
  await expect(opener).toBeFocused()
  await opener.click()
  await expect(modal.getByLabel('Carrier name')).toHaveValue('')
  await modal.getByLabel('Carrier name').fill(carrier.name)
  await modal.getByLabel('Carrier code').fill(carrier.code)
  await modal.getByLabel('Tracking URL template').fill(carrier.trackingUrlTemplate)
  await modal.getByRole('button', { name: 'Create carrier' }).click()
  await expect(modal).toHaveCount(0)
  await expect(page.getByRole('row', { name: /Fixture Courier/ })).toBeVisible()
  await expect(page.getByText('Carrier added.', { exact: true })).toBeVisible()
  const services = page.getByRole('region', { name: 'Carrier services' })
  await services.getByLabel('Service name').fill(service.name)
  await services.getByLabel('Service code').fill(service.code)
  await services.getByRole('button', { name: 'Add service' }).click()
  await expect(services.getByText(/Express \(express\)/)).toBeVisible()
  await page.getByRole('button', { name: `Edit rate configuration for ${carrier.name}` }).click()
  const rateDialog = page.getByRole('dialog', { name: 'Rate configuration' })
  await expect(rateDialog.getByText(service.name, { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(rateDialog).toHaveCount(0)
  await services.getByRole('button', { name: 'Done' }).click()
  await expect(services).toHaveCount(0)
})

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
