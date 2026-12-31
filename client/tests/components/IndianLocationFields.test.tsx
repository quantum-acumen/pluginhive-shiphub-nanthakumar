import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { request } from '../../src/api/request'
import IndianLocationFields from '../../src/components/IndianLocationFields'
import type { ShippingAddress } from '../../src/types/order'

vi.mock('../../src/api/request')

afterEach(() => { cleanup(); vi.resetAllMocks() })

function Form() {
  const [address, setAddress] = useState<ShippingAddress>({ countryCode: 'IN', name: '', street: '', city: '' })
  return <IndianLocationFields value={address} onChange={setAddress} />
}

test('fills the state and lets the user choose among settlements sharing a PIN', async () => {
  vi.mocked(request).mockImplementation(async (path) => {
    if (path.endsWith('/states')) return [{ id: 4, name: 'Haryana' }]
    if (path.includes('/cities?')) return { cities: [], hasMore: false }
    return { pincode: '124513', locations: [
      { stateId: 4, state: 'Haryana', cityId: 10, city: 'Bainsi', locality: null },
      { stateId: 4, state: 'Haryana', cityId: 11, city: 'Gugaheri', locality: null },
      { stateId: 4, state: 'Haryana', cityId: null, city: null, locality: 'Postal office' },
    ] }
  })
  const { container } = render(<Form />)
  fireEvent.change(screen.getByLabelText('PIN code'), { target: { value: '124513' } })
  const city = screen.getByLabelText<HTMLInputElement>('City, town or village')
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('State or union territory').value).toBe('Haryana'))
  expect(city.value).toBe('')
  expect(screen.getByRole('status').textContent).toContain('Choose the city, town or village')
  expect(Array.from(container.querySelectorAll<HTMLDataListElement>('datalist')).at(-1)?.options.length).toBe(2)
  fireEvent.change(city, { target: { value: 'Gugaheri' } })
  expect(city.value).toBe('Gugaheri')
  expect(screen.queryByRole('status')).toBeNull()
})

test('changing PIN cancels stale lookup and never overwrites a subsequent manual city', async () => {
  const responses = new Map<string, (value: unknown) => void>()
  const signals = new Map<string, AbortSignal>()
  vi.mocked(request).mockImplementation(async (path, options) => {
    if (path.endsWith('/states')) return [{ id: 1, name: 'Tamil Nadu' }, { id: 2, name: 'Kerala' }]
    if (path.includes('/cities?')) return { cities: [{ id: 3, name: 'Chennai' }], hasMore: false }
    const pin = path.split('/').at(-1)!
    signals.set(pin, options?.signal as AbortSignal)
    return new Promise((resolve) => { responses.set(pin, resolve) })
  })
  render(<Form />)
  const pin = screen.getByLabelText('PIN code')
  const state = screen.getByLabelText('State or union territory')
  const city = screen.getByLabelText('City, town or village')
  fireEvent.change(pin, { target: { value: '682001' } })
  await waitFor(() => expect(responses.has('682001')).toBe(true))
  fireEvent.change(pin, { target: { value: '600001' } })
  await waitFor(() => expect(signals.get('682001')?.aborted).toBe(true))
  await waitFor(() => expect(responses.has('600001')).toBe(true))
  fireEvent.change(state, { target: { value: 'Tamil Nadu' } })
  fireEvent.change(city, { target: { value: 'Chennai' } })
  await act(async () => {
    responses.get('600001')?.({ pincode: '600001', locations: [{ stateId: 1, state: 'Tamil Nadu', cityId: 9, city: 'Different City', locality: 'Office' }] })
    responses.get('682001')?.({ pincode: '682001', locations: [{ stateId: 2, state: 'Kerala', cityId: 8, city: 'Kochi', locality: 'Office' }] })
  })
  expect((state as HTMLInputElement).value).toBe('Tamil Nadu')
  expect((city as HTMLInputElement).value).toBe('Chennai')
  expect((await screen.findByRole('status')).textContent).toContain('PIN code does not match')
  fireEvent.change(state, { target: { value: 'Kerala' } })
  expect((city as HTMLInputElement).value).toBe('')
  expect((pin as HTMLInputElement).value).toBe('600001')
})
