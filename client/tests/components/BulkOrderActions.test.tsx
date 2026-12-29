import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, expect, test, vi } from 'vitest'
import { getOrder } from '../../src/api/orders'
import { read, request } from '../../src/api/request'
import type { Seller } from '../../src/api/references'
import { BulkOrderDialogs, BulkOrderToolbar } from '../../src/components/BulkOrderActions'
import OrderTable from '../../src/components/OrderTable'
import { useBulkOrderActions } from '../../src/hooks/useBulkOrderActions'
import { order, rate } from '../shippingFixtures'

vi.mock('../../src/api/orders')
vi.mock('../../src/api/request')

beforeAll(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { value(this: HTMLDialogElement) { this.open = true } },
    close: { value(this: HTMLDialogElement) { this.open = false } },
  })
})

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

const seller: Seller = { id: order.sellerId, name: 'Primary Seller', isActive: true, email: 'seller@example.test',
  address: null, carrierIds: [], carrierId: null, carrierName: null, businessCategories: [],
  otherBusinessCategory: null, createdAt: order.createdAt, updatedAt: order.createdAt }
const otherSeller = { ...seller, id: 'seller-2', name: 'Other Seller' }
const orders = [
  { ...order, selectedRate: rate },
  { ...order, id: 'order-2', orderNumber: 'SH-2', selectedRate: rate },
  { ...order, id: 'order-3', orderNumber: 'SH-3' },
  { ...order, id: 'order-4', orderNumber: 'SH-4', selectedRate: rate, shippingLabelGenerated: true },
]

function Orders({ admin, onChanged }: { admin: boolean; onChanged: () => void }) {
  const actions = useBulkOrderActions(orders, true)
  return <>
    <BulkOrderToolbar actions={actions} />
    <OrderTable orders={orders} onOpen={() => {}} selection={actions.selection} />
    <BulkOrderDialogs actions={actions} sellers={admin ? [seller, otherSeller] : undefined} onChanged={onChanged} />
  </>
}

test.each([false, true])('reviews and retries a bulk label job (admin: %s)', async (admin) => {
  const user = userEvent.setup()
  const onChanged = vi.fn()
  const bulkUrl = '/api/v1/orders/labels/bulk'
  const rows = [{ row: 1, orderId: order.id, state: 'succeeded' },
    { row: 2, orderId: 'order-2', state: 'failed', message: 'Carrier unavailable' }]
  const partial = { jobId: 'job-1', status: 'Completed with errors', mode: 'execute', total: 2, processed: 2,
    successful: 1, failed: 1, rows }
  const queued = { ...partial, status: 'Queued', processed: 0, successful: 0, failed: 0,
    rows: rows.map(({ row, orderId }) => ({ row, orderId, state: 'pending' })) }
  vi.mocked(read).mockResolvedValue({ bulkJobs: true, outboundWebhooks: false })
  vi.mocked(getOrder).mockImplementation(async (id) => {
    const selected = orders.find((entry) => entry.id === id)!
    return admin && id === 'order-3' ? { ...selected, sellerId: otherSeller.id, selectedRate: rate } : selected
  })
  vi.mocked(request)
    .mockRejectedValueOnce(new Error('Connection lost'))
    .mockResolvedValueOnce(queued)
    .mockResolvedValueOnce(partial)
    .mockResolvedValueOnce({ ...queued, processed: 1, successful: 1, rows: [rows[0], queued.rows[1]] })
    .mockResolvedValueOnce({ ...partial, status: 'Completed', successful: 2, failed: 0,
      rows: [rows[0], { row: 2, orderId: 'order-2', state: 'succeeded' }] })

  render(<Orders admin={admin} onChanged={onChanged} />)
  const selectAll = await screen.findByRole('checkbox', { name: 'Select all orders on this page' })
  expect(screen.queryByRole('button', { name: 'Bulk Generate Labels' })).toBeNull()
  await user.click(screen.getByRole('checkbox', { name: 'Select order SH-4' }))
  expect(screen.queryByRole('button', { name: 'Bulk Generate Labels' })).toBeNull()
  await user.click(selectAll)
  await user.click(screen.getByRole('button', { name: 'Bulk Generate Labels' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Generate labels' }))
  expect(dialog.getByText(/Label already generated/)).toBeTruthy()
  if (admin) {
    await user.selectOptions(dialog.getByLabelText('Seller'), seller.id)
    expect(dialog.getByText(/Outside selected seller/)).toBeTruthy()
  } else {
    expect(dialog.getByText(/Package dimensions required/)).toBeTruthy()
  }
  expect(dialog.getByText('2 eligible selected orders.')).toBeTruthy()
  const confirm = dialog.getByRole('button', { name: 'Confirm and generate' })
  await user.click(confirm)
  await dialog.findByRole('alert')
  await user.click(confirm)
  await dialog.findByText(/Queued · 0 of 2 processed/)
  const [path, submission] = vi.mocked(request).mock.calls[0]
  expect(path).toBe(bulkUrl)
  expect(JSON.parse(submission?.body as string)).toEqual({
    orderIds: [order.id, 'order-2'], policy: 'selected', ...(admin ? { sellerId: seller.id } : {}),
  })
  expect(vi.mocked(request).mock.calls[1]).toEqual([path, submission])
  await dialog.findByText(/Carrier unavailable/, {}, { timeout: 3000 })
  await user.click(dialog.getByRole('button', { name: 'Close' }))
  await user.click(screen.getByRole('button', { name: 'View label job' }))
  await user.click(dialog.getByRole('button', { name: 'Retry failed' }))
  expect(request).toHaveBeenCalledWith(`${bulkUrl}/job-1/retry`, { method: 'POST' })
  await dialog.findByText(/Completed · 2 of 2 processed · 2 successful · 0 failed/, {}, { timeout: 3000 })
  expect(onChanged).toHaveBeenCalledTimes(2)
})

test('collects missing dimensions before authorizing a cheapest-rate purchase', async () => {
  const user = userEvent.setup()
  vi.mocked(read).mockResolvedValue({ bulkJobs: true, outboundWebhooks: false })
  vi.mocked(getOrder).mockResolvedValue(orders[2])
  vi.mocked(request).mockResolvedValue({ jobId: 'job-2', status: 'Queued', mode: 'execute', total: 1, processed: 0,
    successful: 0, failed: 0, dispatchDelayed: true, rows: [] })

  render(<Orders admin={false} onChanged={vi.fn()} />)
  await user.click(await screen.findByRole('checkbox', { name: 'Select order SH-3' }))
  await user.click(screen.getByRole('button', { name: 'Bulk Generate Labels' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Generate labels' }))
  const confirm = dialog.getByRole<HTMLButtonElement>('button', { name: 'Confirm and generate' })
  await user.click(dialog.getByRole('checkbox', { name: /authorize purchase/i }))
  expect(confirm.disabled).toBe(true)
  const fields = within(dialog.getByRole('group', { name: 'Package dimensions for SH-3' }))
  await user.type(fields.getByLabelText('Length (cm)'), '30')
  await user.type(fields.getByLabelText('Width (cm)'), '20')
  await user.type(fields.getByLabelText('Height (cm)'), '10')
  expect(confirm.disabled).toBe(false)
  await user.click(confirm)
  expect(JSON.parse(vi.mocked(request).mock.calls[0][1]?.body as string)).toEqual({
    orderIds: ['order-3'], policy: 'cheapest', dimensionsByOrder: { 'order-3': { lengthCm: 30, widthCm: 20, heightCm: 10 } },
  })
  expect(await dialog.findByText(/The bulk queue is unavailable/)).toBeTruthy()
})
