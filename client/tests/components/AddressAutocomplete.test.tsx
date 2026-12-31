import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { request } from '../../src/api/request'
import { normalizeApiError } from '../../src/utils/errorHandler'
import AddressAutocomplete from '../../src/components/AddressAutocomplete'
import { ShippingAddressFields } from '../../src/components/ShipmentFields'
import type { CreateOrderInput } from '../../src/types/order'

vi.mock('../../src/api/request')

afterEach(() => { cleanup(); vi.resetAllMocks(); vi.useRealTimers() })

const result = { id: 'MPTEST', label: 'New Street', description: 'New Street, Chennai', street: 'New Street',
  city: 'Chennai', region: 'Tamil Nadu', postalCode: '600001', countryCode: 'IN' }
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

test('explains how to enable search when the local API has no Mappls key', async () => {
  vi.useFakeTimers()
  vi.mocked(request).mockRejectedValue(normalizeApiError({ error: { code: 'ADDRESS_SEARCH_NOT_CONFIGURED' } }, 503))
  render(<AddressAutocomplete onSelect={vi.fn()} />)
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Bangalore' } })
  await advance(400)
  expect(screen.getByRole('status').textContent).toContain('MAPPLS_WORLD_API_KEY')
  expect(screen.getByRole('status').textContent).toContain('enter the address manually')
})

test('debounces search for 400 ms, skips unchanged inputs and discards late results', async () => {
  vi.useFakeTimers()
  const responses = new Map<string, { resolve: (value: unknown) => void; signal?: AbortSignal | null }>()
  vi.mocked(request).mockImplementation(async (_path, options) => new Promise((resolve) => {
    responses.set(JSON.parse(String(options?.body)).query, { resolve, signal: options?.signal })
  }))
  const select = vi.fn()
  render(<AddressAutocomplete onSelect={select} />)
  const search = screen.getByRole('combobox')
  fireEvent.change(search, { target: { value: 'Ne' } })
  await advance(500)
  expect(request).not.toHaveBeenCalled()
  fireEvent.change(search, { target: { value: 'New' } })
  await advance(399)
  expect(request).not.toHaveBeenCalled()
  await advance(1)
  fireEvent.change(search, { target: { value: 'New ' } })
  await advance(400)
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.change(search, { target: { value: 'New Street' } })
  expect(responses.get('New')?.signal?.aborted).toBe(true)
  await advance(400)
  await act(async () => {
    responses.get('New Street')?.resolve({ items: [result] })
    responses.get('New')?.resolve({ items: [{ ...result, label: 'Stale' }] })
  })
  expect(screen.queryByText('Stale')).toBeNull()
  fireEvent.keyDown(search, { key: 'ArrowDown' })
  fireEvent.keyDown(search, { key: 'Enter' })
  expect(select).toHaveBeenCalledWith(result)
  expect(screen.getByRole('link', { name: '© MAPPLS' })).toBeTruthy()
  await advance(400)
  expect(request).toHaveBeenCalledTimes(2)
})

test('edits a previously saved address, keeping line 2 and leaving incomplete provider fields editable', async () => {
  vi.useFakeTimers()
  vi.mocked(request).mockResolvedValue({ items: [{ ...result, city: '', postalCode: '' }] })
  function EditAddress() {
    const address = { name: 'Sender', street: 'Old Street', street2: 'Flat 4', city: 'Old City', region: 'Tamil Nadu',
      postalCode: '600002', countryCode: 'IN' }
    const [form, setForm] = useState<CreateOrderInput>({
      senderAddress: address, receiverAddress: address, customerName: 'Fixture', origin: 'Old City', destination: 'Old City',
      shipmentDate: '', estimatedDelivery: '', weightKg: 1, packageCount: 1,
    })
    return <ShippingAddressFields cards form={form} onChange={(changes) => setForm((current) => ({ ...current, ...changes }))} />
  }
  render(<EditAddress />)
  const sender = within(screen.getByRole('group', { name: 'Ship From (Sender)' }))
  const search = sender.getByRole('combobox', { name: 'Search Indian addresses' })
  fireEvent.change(search, { target: { value: 'New Street' } })
  await advance(400)
  fireEvent.click(sender.getByRole('option', { name: /New Street/ }))
  expect(sender.getByLabelText<HTMLInputElement>(/^Address line 1/).value).toBe(result.street)
  expect(sender.getByLabelText<HTMLInputElement>('Address line 2 (optional)').value).toBe('Flat 4')
  expect(sender.getByLabelText<HTMLInputElement>(/^City/).value).toBe('')
  expect(sender.getByLabelText<HTMLInputElement>(/^PIN code/).value).toBe('')
  expect(sender.getByRole('status').textContent).toContain('Complete the missing address fields')
  fireEvent.change(sender.getByLabelText(/^City/), { target: { value: 'Chennai' } })
  fireEvent.change(sender.getByLabelText(/^PIN code/), { target: { value: '600001' } })
  expect(sender.queryByText('Complete the missing address fields manually.')).toBeNull()
})
