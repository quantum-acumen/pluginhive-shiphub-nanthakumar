import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import FulfilmentPanel from '../../src/components/FulfilmentPanel'
import { createShippingLabel, getShipment } from '../../src/api/orders'
import { order, rate, shipment } from '../shippingFixtures'

vi.mock('../../src/api/orders')

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
  vi.restoreAllMocks()
})

test('generates a label for an order with a selected rate and retains a printable label action', async () => {
  vi.mocked(getShipment).mockResolvedValue(null)
  vi.mocked(createShippingLabel).mockResolvedValue(shipment)
  vi.spyOn(window, 'open').mockReturnValue(null)
  const onLabelGenerated = vi.fn()
  render(<FulfilmentPanel order={{ ...order, selectedRate: rate }} trackingRevision={0}
    onOrderUpdated={vi.fn()} onLabelGenerated={onLabelGenerated} />)

  await userEvent.setup().click(await screen.findByRole('button', { name: 'Generate shipping label' }))

  await screen.findByRole('button', { name: 'Open printable label' })
  expect(createShippingLabel).toHaveBeenCalledExactlyOnceWith(order.id, order.sellerId)
  expect(onLabelGenerated).toHaveBeenCalledExactlyOnceWith(order.id)
})
