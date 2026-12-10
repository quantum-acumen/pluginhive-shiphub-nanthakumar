import type { ShippingOrder, ShippingShipment } from '../types/order'

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character] ?? character)
}

export function openLabelTab(): Window | null {
  const labelTab = window.open('', '_blank')
  if (labelTab) {
    labelTab.opener = null
    labelTab.document.write('<!doctype html><html><head><title>Preparing shipping label</title></head><body>Preparing shipping label…</body></html>')
    labelTab.document.close()
  }
  return labelTab
}

export function renderShippingLabel(
  labelTab: Window,
  order: ShippingOrder,
  shipment: ShippingShipment,
): void {
  const dimensions = order.selectedRate?.dimensions
  const dimensionText = dimensions
    ? `${dimensions.lengthCm} × ${dimensions.widthCm} × ${dimensions.heightCm} cm`
    : 'Not recorded'
  const fields = {
    orderNumber: escapeHtml(order.orderNumber),
    customer: escapeHtml(order.customerName),
    destination: escapeHtml(order.destination),
    origin: escapeHtml(order.origin),
    weight: `${order.weightKg} kg`,
    dimensions: escapeHtml(dimensionText),
    shipmentDate: escapeHtml(order.shipmentDate),
    packageCount: String(order.packageCount),
    carrier: escapeHtml(shipment.carrierName),
    service: escapeHtml(shipment.serviceName),
    tracking: escapeHtml(shipment.trackingNumber),
    reference: escapeHtml(shipment.labelReference),
  }
  const document = labelTab.document
  document.open()
  document.write(`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Shipping label ${fields.orderNumber}</title>
        <style>
          body { max-width: 720px; margin: 24px auto; padding: 0 16px; color: #111; font: 16px/1.45 Arial, sans-serif; }
          h1 { margin: 0 0 20px; font-size: 22px; }
          h2 { margin: 0 0 8px; font-size: 14px; }
          .addresses { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; margin-bottom: 20px; }
          .address p { margin: 0; white-space: pre-wrap; }
          table { width: 100%; margin: 0 0 20px; border-collapse: collapse; }
          th, td { padding: 7px 9px; border: 1px solid #777; text-align: left; vertical-align: top; }
          th { width: 36%; font-weight: 700; }
          .tracking { margin: 18px 0; padding: 14px; border: 2px solid #111; text-align: center; }
          .tracking strong { display: block; overflow-wrap: anywhere; font-size: 20px; }
          .print { margin-bottom: 18px; padding: 8px 14px; font: inherit; }
          @media print { body { margin: 0; max-width: none; } .print { display: none; } }
        </style>
      </head>
      <body>
        <main>
          <h1>Shipping label preview</h1>
          <section class="addresses">
            <div class="address"><h2>Ship to</h2><p><strong>${fields.customer}</strong><br />${fields.destination}</p></div>
            <div class="address"><h2>From</h2><p>ShipHub Seller<br />${fields.origin}</p></div>
          </section>
          <table><tbody>
            <tr><th>Order ID</th><td>${fields.orderNumber}</td></tr>
            <tr><th>Weight</th><td>${fields.weight}</td></tr>
            <tr><th>Dimensions</th><td>${fields.dimensions}</td></tr>
            <tr><th>Shipping date</th><td>${fields.shipmentDate}</td></tr>
            <tr><th>Packages</th><td>${fields.packageCount}</td></tr>
            <tr><th>Carrier / service</th><td>${fields.carrier} / ${fields.service}</td></tr>
            <tr><th>Label reference</th><td>${fields.reference}</td></tr>
          </tbody></table>
          <section class="tracking"><h2>Tracking number</h2><strong>${fields.tracking}</strong></section>
        </main>
        <button class="print" type="button" onclick="window.print()">Print label</button>
      </body>
    </html>`)
  document.close()
  labelTab.focus()
}
