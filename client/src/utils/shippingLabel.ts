import type { ShippingAddress, ShippingOrder, ShippingShipment } from '../types/order'

type DocumentView = 'parcel-label' | 'stored-label' | 'manifest'
type StoredDocument = Record<string, unknown>

const documentTitles = {
  'parcel-label': 'Shipping label',
  'stored-label': 'Stored shipping label',
  manifest: 'Shipment manifest',
}

function escapeHtml(value: string | number): string {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character] ?? character)
}

export function openShipmentDocumentTab(view: DocumentView): Window | null {
  const tab = window.open('', '_blank')
  if (tab) {
    tab.opener = null
    const title = documentTitles[view]
    tab.document.write(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><p role="status">Preparing document…</p></body></html>`)
    tab.document.close()
  }
  return tab
}

function storedText(document: StoredDocument, key: string): string | undefined {
  const value = document[key]
  return typeof value === 'string' && value.trim() ? value : undefined
}

function formatTimestamp(value: string | null): string {
  const date = value ? new Date(value) : null
  return date && !Number.isNaN(date.getTime())
    ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
    : 'Not recorded'
}

function detailList(rows: [string, string | number][]): string {
  return `<dl class="details">${rows.map(([label, value]) =>
    `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}</dl>`
}

// Label Print Step 07 -> Build a printable document whose Print button invokes the browser print dialog.
function writeDocument(
  tab: Window,
  view: DocumentView,
  orderNumber: string,
  content: string,
  printLabel: string,
): void {
  const title = documentTitles[view]
  const document = tab.document
  document.open()
  document.write(`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>${title} · ${escapeHtml(orderNumber)}</title>
        <style>
          * { box-sizing: border-box; }
          body { margin: 0 auto; padding: 32px 16px; color: #000; background: #fff; font: 15px/1.45 Arial, sans-serif; overflow-wrap: anywhere; }
          h1, h2, p, dl, dd { margin: 0; }
          h1 { font-size: 28px; line-height: 1.15; }
          h2, dt { font-weight: 700; font-size: 12px; }
          dd { margin-top: 4px; }
          .identifier { font-family: ui-monospace, monospace; overflow-wrap: anywhere; }
          .route { white-space: pre-wrap; }
          .print { margin-top: 24px; padding: 6px 0; border: 0; background: none; color: inherit; font: inherit; text-decoration: underline; cursor: pointer; }
          .details { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px 24px; }

          .parcel-label { max-width: 420px; }
          .parcel { display: grid; gap: 16px; }
          .parcel header { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 6px 14px; }
          .parcel h1 { font-size: 17px; }
          .parcel .recipient strong { display: block; margin: 4px 0; font-size: 24px; }
          .parcel .tracking strong { display: block; margin-top: 4px; font-size: 20px; }
          .parcel footer { font-size: 12px; }

          .stored-label { max-width: 720px; }
          .record header .identifier { display: block; margin-top: 10px; font-size: 18px; }
          .record section { margin-top: 24px; }
          .record h2 { margin-bottom: 12px; font-size: 16px; }

          .manifest { max-width: 1000px; }
          .handoff header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 14px 24px; }
          .handoff header .identifier { font-size: 17px; font-weight: 700; }
          .handoff dl { margin: 18px 0; }
          .shipment-list { overflow-x: auto; }
          table { width: 100%; border-collapse: collapse; }
          caption { text-align: left; padding-bottom: 8px; font-weight: 700; }
          th, td { padding: 8px 12px 8px 0; text-align: left; vertical-align: top; }
          tfoot { font-weight: 700; }

          @media screen and (max-width: 480px) {
            .details { grid-template-columns: 1fr; }
            .handoff table { min-width: 540px; }
          }
          @media print {
            body { padding: 0; max-width: none; font-size: 12px; }
            .print { display: none; }
            .shipment-list { overflow: visible; }
            tr { break-inside: avoid; }
          }
          ${view === 'parcel-label' ? '@page { size: 4in 6in; margin: 0.18in; }' : ''}
        </style>
      </head>
      <body class="${view}">
        ${content}
        <button class="print" type="button">${printLabel}</button>
      </body>
    </html>`)
  document.close()
  document.querySelector('.print')?.addEventListener('click', () => tab.print())
  tab.focus()
}

function addressText(address: ShippingAddress) {
  return [address.street, address.street2, address.locality, [address.city, address.region, address.postalCode].filter(Boolean).join(' '), address.countryCode]
    .filter(Boolean).join('\n')
}

export function renderShippingLabel(tab: Window, order: ShippingOrder, shipment: ShippingShipment): void {
  const dimensions = order.selectedRate?.dimensions
  const size = dimensions ? ` · ${dimensions.lengthCm} × ${dimensions.widthCm} × ${dimensions.heightCm} cm` : ''
  const packages = `${order.packageCount} ${order.packageCount === 1 ? 'package' : 'packages'}`
  writeDocument(tab, 'parcel-label', order.orderNumber, `
    <main class="parcel">
      <header><h1>Shipping label</h1><strong>${escapeHtml(shipment.carrierName)} / ${escapeHtml(shipment.serviceName)}</strong></header>
      <section class="recipient">
        <h2>Ship to</h2>
        <strong>${escapeHtml(order.receiverAddress?.name ?? order.customerName)}</strong>
        <p class="route">${escapeHtml(order.receiverAddress ? addressText(order.receiverAddress) : order.destination)}</p>
      </section>
      <section><h2>Ship from</h2><p class="route">${escapeHtml(order.senderAddress
        ? `${order.senderAddress.name}\n${addressText(order.senderAddress)}` : order.origin)}</p></section>
      <section class="tracking"><h2>Tracking number</h2><strong class="identifier">${escapeHtml(shipment.trackingNumber)}</strong></section>
      <footer>
        <p>${escapeHtml(packages)} · ${escapeHtml(order.weightKg)} kg${escapeHtml(size)}</p>
        <p>Order ${escapeHtml(order.orderNumber)} · ${escapeHtml(order.shipmentDate)}</p>
        <p class="identifier">${escapeHtml(shipment.labelReference)}</p>
      </footer>
    </main>`, 'Print label')
}

export function renderStoredShippingLabel(
  tab: Window,
  order: ShippingOrder,
  shipment: ShippingShipment,
  storedDocument: StoredDocument,
): void {
  const reference = storedText(storedDocument, 'labelReference') ?? shipment.labelReference
  writeDocument(tab, 'stored-label', order.orderNumber, `
    <main class="record">
      <header>
        <h1>Stored shipping label</h1>
        <strong class="identifier">${escapeHtml(reference)}</strong>
      </header>
      <section>
        <h2>Saved carrier record</h2>
        ${detailList([
          ['Tracking number', storedText(storedDocument, 'trackingNumber') ?? shipment.trackingNumber],
          ['Carrier', storedText(storedDocument, 'carrierName') ?? shipment.carrierName],
          ['Service', storedText(storedDocument, 'serviceName') ?? shipment.serviceName],
          ['Carrier code', storedText(storedDocument, 'carrierCode') ?? shipment.carrierCode],
          ['Rate ID', storedText(storedDocument, 'rateId') ?? shipment.rateId],
          ['Created', formatTimestamp(storedText(storedDocument, 'createdAt') ?? shipment.createdAt)],
        ])}
      </section>
      <section>
        <h2>Linked order</h2>
        ${detailList([
          ['Order number', order.orderNumber],
          ['Recipient', order.customerName],
          ['Destination', order.destination],
          ['Shipping date', order.shipmentDate],
        ])}
      </section>
    </main>`, 'Print stored record')
}

export function renderShipmentManifest(
  tab: Window,
  order: ShippingOrder,
  shipment: ShippingShipment,
  storedDocument: StoredDocument,
): void {
  const reference = storedText(storedDocument, 'manifestReference') ?? shipment.manifestReference ?? 'Not recorded'
  const tracking = storedText(storedDocument, 'trackingNumber') ?? shipment.trackingNumber
  writeDocument(tab, 'manifest', order.orderNumber, `
    <main class="handoff">
      <header>
        <h1>Shipment manifest</h1>
        <strong class="identifier">${escapeHtml(reference)}</strong>
      </header>
      ${detailList([
        ['Carrier', shipment.carrierName],
        ['Manifest created', formatTimestamp(storedText(storedDocument, 'createdAt') ?? shipment.manifestCreatedAt)],
        ['Origin', order.origin],
        ['Shipping date', order.shipmentDate],
      ])}
      <div class="shipment-list" role="region" aria-label="Shipments for carrier handoff" tabindex="0">
        <table>
          <caption>Shipments for carrier handoff</caption>
          <thead><tr><th scope="col">Order</th><th scope="col">Tracking number</th><th scope="col">Recipient / destination</th><th scope="col">Service</th><th scope="col">Packages</th><th scope="col">Weight</th></tr></thead>
          <tbody><tr>
            <td>${escapeHtml(order.orderNumber)}</td>
            <td class="identifier">${escapeHtml(tracking)}</td>
            <td>${escapeHtml(order.customerName)}<br>${escapeHtml(order.destination)}</td>
            <td>${escapeHtml(shipment.serviceName)}</td>
            <td>${escapeHtml(order.packageCount)}</td>
            <td>${escapeHtml(order.weightKg)} kg</td>
          </tr></tbody>
          <tfoot><tr><th scope="row" colspan="4">Total for 1 shipment</th><td>${escapeHtml(order.packageCount)}</td><td>${escapeHtml(order.weightKg)} kg</td></tr></tfoot>
        </table>
      </div>
    </main>`, 'Print manifest')
}
