import { memo } from 'react'
import type { OrderListRow } from '../types/order'
import { shipmentTypeLabel } from '../utils/shipmentDraft'
import { formatOrderDate } from '../utils/formatOrderDate'

interface OrderTableProps {
  orders: OrderListRow[]
  showProduct?: boolean
  showShipment?: boolean
  selection?: { selected: ReadonlySet<string>; toggle: (id: string) => void; togglePage: () => void }
  onOpen: (id: string) => void
}

export default memo(function OrderTable({ orders, showShipment, showProduct, onOpen, selection }: OrderTableProps) {
  return (
    <div className="table-card">
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              {selection && <th><input type="checkbox" aria-label="Select all orders on this page"
                checked={orders.every(({ id }) => selection.selected.has(id))}
                ref={(input) => {
                  if (input) input.indeterminate = orders.some(({ id }) => selection.selected.has(id)) && !orders.every(({ id }) => selection.selected.has(id))
                }}
                onChange={selection.togglePage} /></th>}
              <th>Order</th>
              <th>Customer</th>
              {showProduct && <th>Product</th>}
              <th>Route</th>
              <th>Shipment type</th>
              <th>Source</th>
              <th>Ship date</th>
              <th>Delivery</th>
              <th>Status</th>
              {showShipment && <><th>Shipment</th><th>Carrier</th><th>Tracking number</th></>}
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <tr
                key={order.id}
                className="order-row"
                onClick={() => onOpen(order.id)}
              >
                {selection && <td onClick={(event) => event.stopPropagation()}>
                  <input type="checkbox" aria-label={`Select order ${order.orderNumber}`}
                    checked={selection.selected.has(order.id)} onChange={() => selection.toggle(order.id)} />
                </td>}
                <td>
                  <a
                    className="order-link"
                    href={`#/orders/${encodeURIComponent(order.id)}`}
                    onClick={(event) => {
                      event.preventDefault()
                      onOpen(order.id)
                    }}
                  >
                    {order.orderNumber}
                  </a>
                </td>
                <td>{order.customerName}</td>
                {showProduct && <td>{order.productName ?? '—'}</td>}
                <td>{order.origin} <span className="inline-arrow">→</span> {order.destination}</td>
                <td>{shipmentTypeLabel(order.shipmentType)}</td>
                <td>{order.source === 'external' ? 'External API' : order.source === 'import' ? 'File import' : 'Manual'}</td>
                <td>{formatOrderDate(order.shipmentDate)}</td>
                <td>{formatOrderDate(order.estimatedDelivery)}</td>
                <td>
                  <span className={`status status-${order.status.toLowerCase().replace(' ', '-')}`}>
                    {order.status}
                  </span>
                </td>
                {showShipment && (
                  <>
                    <td>{order.shipmentStatus?.replace(/([a-z])([A-Z])/g, '$1 $2') ?? '—'}</td>
                    <td>{order.carrierName ?? '—'}</td>
                    <td>{order.trackingNumber ?? '—'}</td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
})
