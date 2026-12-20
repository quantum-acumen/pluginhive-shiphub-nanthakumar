import { HttpError } from '../errors.js'
import { destinationRule } from './carrierCapabilities.js'
import { validateCustoms } from './shipmentDetails.js'

const titles = {
  'commercial-invoice': 'Commercial invoice',
  'customs-declaration': 'Customs declaration',
}
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const escape = (value) => String(value).replace(/[&<>"']/g, (character) => entities[character])
const addressLine = (address) => [address.name, address.street, address.city, address.region, address.postalCode, address.countryCode]
  .filter(Boolean).join(', ')

export function createCustomsDocuments(order, carrier) {
  if (order.shipmentType !== 'INTERNATIONAL') return []
  const customs = validateCustoms(order.customs, order.productQuantity)
  const required = new Set(destinationRule(carrier, order).documents ?? [])
  if (customs.purpose === 'SALE') required.add('commercial-invoice')
  return [...required].map((type) => {
    try {
      const title = titles[type]
      if (!title) throw new Error('Unknown customs document type')
      const rows = [
        ['Reference', `${order.orderNumber}-${type === 'commercial-invoice' ? 'CI' : 'CD'}`],
        ['Shipment date', order.shipmentDate],
        ['Sender', addressLine(order.senderAddress)],
        ['Receiver', addressLine(order.receiverAddress)],
        ['Product', order.productName],
        ['Description', customs.description],
        ['HS code', customs.hsCode],
        ['Country of origin', customs.countryOfOrigin],
        ['Quantity', order.productQuantity],
        ['Total declared value', new Intl.NumberFormat('en', { style: 'currency', currency: customs.currency, currencyDisplay: 'code' }).format(customs.declaredValue)],
        ['Purpose', customs.purpose],
        ['Packages', order.packageCount],
        ['Total weight (kg)', order.weightKg],
        ['Incoterm', customs.incoterm],
        ['Sender tax ID', customs.senderTaxId],
        ['Receiver tax ID', customs.receiverTaxId],
        ['Customs reference', customs.customsReference],
      ].filter(([, value]) => value != null).map(([label, value]) =>
        `<tr><th scope="row">${escape(label)}</th><td>${escape(value)}</td></tr>`).join('')
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:16px system-ui;margin:2rem}table{border-collapse:collapse}th,td{padding:.5rem;border:1px solid #888;text-align:left}</style>
</head><body><h1>${title}</h1><table>${rows}</table></body></html>`
      return { type, title, fileName: `${order.orderNumber}-${type}.html`, html }
    } catch {
      const invoice = type === 'commercial-invoice'
      throw new HttpError(500, invoice ? 'COMMERCIAL_INVOICE_GENERATION_FAILED' : 'CUSTOMS_DOCUMENT_GENERATION_FAILED',
        `The ${invoice ? 'commercial invoice' : 'customs declaration'} could not be generated. No label was requested.`)
    }
  })
}
