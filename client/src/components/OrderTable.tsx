import { memo } from 'react'
import type { OrderListRow } from '../types/order'
import { shipmentTypeLabel } from '../utils/shipmentDraft'
import { formatOrderDate } from '../utils/formatOrderDate'

interface OrderTableProps {
  orders: OrderListRow[]
  showProduct?: boolean
  showShipment?: boolean
  onOpen: (id: string) => void
}

export default memo(function OrderTable({ orders, showShipment, showProduct, onOpen }: OrderTableProps) {
  return (
    <div className="table-card">
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Order</th>
              <th>Customer</th>
              {showProduct && <th>Product</th>}
              <th>Route</th>
              <th>Shipment type</th>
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
