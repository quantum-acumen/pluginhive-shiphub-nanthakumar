import { useEffect, useRef, useState } from 'react'
import type { CreateOrderInput, CustomsDeclaration, ShippingAddress } from '../types/order'
import { addSellerProduct, getSellerProducts } from '../api/orders'
import type { SellerProduct } from '../api/orders'
import { errorMessage } from '../utils/errorHandler'
import ErrorMessage from './common/ErrorMessage'
import { defaultPackageDimensions, draftShipmentType, shipmentTypeLabel } from '../utils/shipmentDraft'

const emptyAddress: ShippingAddress = { name: '', street: '', city: '', region: '', postalCode: '', countryCode: '' }
const emptyCustoms: CustomsDeclaration = { description: '', hsCode: '', countryOfOrigin: '', declaredValue: 0, currency: '', purpose: '' }
const dimensions = [['lengthCm', 'Length'], ['widthCm', 'Width'], ['heightCm', 'Height']] as const
const incoterms = ['EXW', 'FCA', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP', 'FAS', 'FOB', 'CFR', 'CIF']

function AddressFields({ title, value, onChange, role }: {
  title: string
  value: ShippingAddress
  onChange: (address: ShippingAddress) => void
  role?: 'sender' | 'receiver'
}) {
  const regionRequired = ['US', 'CA', 'IN', 'AU'].includes(value.countryCode)
  const fields = [
    ['name', 'Name', 120, true],
    ['street', 'Street address', 150, true],
    ['city', 'City', 120, true],
    ['region', 'State or province', 120, regionRequired],
    ['postalCode', 'Postal code', 20, regionRequired],
    ['countryCode', role ? 'Country code' : 'Two-letter country code', 2, true],
  ] as const
  const orderedFields = role ? [fields[0], fields[5], ...fields.slice(1, 5)] : fields
  const inputs = <div className={role ? 'form-grid order-address-fields' : 'form-grid'}>
    {orderedFields.map(([key, label, maxLength, required]) => <label key={key} data-field={key}>
      <span>{label}{role && required && <span className="order-field-required" aria-hidden="true"> *</span>}</span>
      <input required={required} maxLength={maxLength} value={value[key] ?? ''}
        pattern={key === 'countryCode' ? '[A-Za-z]{2}' : undefined}
        placeholder={role && key === 'countryCode' ? 'e.g. IN' : undefined}
        onChange={(event) => onChange({ ...value, [key]: key === 'countryCode' ? event.target.value.toUpperCase() : event.target.value })} />
    </label>)}
  </div>
  if (role) return <div className="order-address" data-address={role} role="group" aria-label={title}>
    <h4>{title}</h4>
    {inputs}
  </div>

  return <fieldset className="rate-fieldset shipment-fieldset">
    <legend>{title}</legend>
    {inputs}
  </fieldset>
}

type ShipmentFieldsProps = {
  form: CreateOrderInput
  onChange: (changes: Partial<CreateOrderInput>) => void
}

export function ShippingAddressFields({ form, onChange, cards }: ShipmentFieldsProps & { cards?: boolean }) {
  return <>
    <AddressFields title={cards ? 'Ship From (Sender)' : 'Sender address'} role={cards ? 'sender' : undefined}
      value={form.senderAddress ?? emptyAddress} onChange={(senderAddress) => onChange({ senderAddress, origin: senderAddress.city })} />
    <AddressFields title={cards ? 'Ship To (Receiver)' : 'Receiver address'} role={cards ? 'receiver' : undefined}
      value={form.receiverAddress ?? emptyAddress} onChange={(receiverAddress) => onChange({ receiverAddress, destination: receiverAddress.city })} />
  </>
}

export function ProductPicker({ sellerId, value, onChange, compact }: {
  sellerId?: string
  value?: string
  onChange: (id: string) => void
  compact?: boolean
}) {
  const [products, setProducts] = useState<SellerProduct[]>()
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const [adding, setAdding] = useState(false)
  const [saving, setSaving] = useState(false)
  const [name, setName] = useState('')
  const [category, setCategory] = useState('')
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (!sellerId) return
    let active = true
    // Product Selection Step 01 -> Load the selected seller's catalog from GET /api/v1/products.
    getSellerProducts(sellerId).then((items) => {
      if (active) setProducts(items)
    }).catch((cause: unknown) => {
      if (active) setError(errorMessage(cause, 'Unable to load this seller’s products.'))
    })
    return () => { active = false }
  }, [sellerId, revision])

  async function addProduct() {
    if (!sellerId || saving) return
    if (!name.trim() || !category.trim()) {
      setError('Enter a product name and category.')
      return
    }
    setError('')
    setSaving(true)
    try {
      // Product Selection Step 02 -> Add the product through POST /api/v1/products and select the returned catalog ID.
      const product = await addSellerProduct(sellerId, { name, category })
      if (!mounted.current) return
      setProducts((items) => [...(items ?? []).filter(({ id }) => id !== product.id), product])
      onChange(product.id)
      setAdding(false)
      setName('')
      setCategory('')
    } catch (cause) {
      setError(errorMessage(cause, 'Unable to add the product.'))
    } finally {
      setSaving(false)
    }
  }

  return <fieldset className={compact ? 'rate-fieldset order-product-picker' : 'rate-fieldset shipment-fieldset'}
    aria-label={compact ? 'Seller product' : undefined}>
    {!compact && <legend>Seller product</legend>}
    <div className={compact ? 'form-grid order-product-fields' : 'form-grid'}>
      <label><span>Product{compact && <span className="order-field-required" aria-hidden="true"> *</span>}</span>
        <select required value={value ?? ''} onChange={(event) => onChange(event.target.value)}>
          <option value="" disabled>{!sellerId ? 'Select a seller first' : !products && !error ? 'Loading products…' : 'Select a product'}</option>
          {products?.map(({ id, name, category }) => <option key={id} value={id}>{name} ({category})</option>)}
        </select>
      </label>
      {adding && <>
        <label>Product name <input maxLength={120} value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label>Product category <input maxLength={120} value={category} onChange={(event) => setCategory(event.target.value)} /></label>
      </>}
    </div>
    <ErrorMessage message={error} onRetry={!products && !adding ? () => { setError(''); setRevision(revision + 1) } : undefined} />
    <button type="button" className={compact && !adding ? 'order-add-product' : 'secondary-button'}
      disabled={!sellerId || saving} onClick={() => {
      if (adding) void addProduct()
      else setAdding(true)
    }}>{adding ? 'Save product' : 'Add a product'}</button>
    {adding && <button type="button" className="secondary-button" disabled={saving} onClick={() => setAdding(false)}>Cancel</button>}
  </fieldset>
}

export function ProductQuantityField({ form, onChange, requiredMark }: ShipmentFieldsProps & { requiredMark?: boolean }) {
  return <label>
    <span>Product quantity{requiredMark && <span className="order-field-required" aria-hidden="true"> *</span>}</span>
    <input type="number" min={1} step={1} required value={form.productQuantity ?? 1}
      onChange={(event) => onChange({ productQuantity: Number(event.target.value) })} />
  </label>
}

export function PackageDimensionFields({ form, onChange, requiredMark }: ShipmentFieldsProps & { requiredMark?: boolean }) {
  const size = form.dimensions ?? defaultPackageDimensions
  return dimensions.map(([key, label]) => <label key={key}>
    <span>{label} (cm){requiredMark && <span className="order-field-required" aria-hidden="true"> *</span>}</span>
    <input type="number" required min={0.01} max={300} step="any" value={size[key]}
      onChange={(event) => onChange({ dimensions: { ...size, [key]: Number(event.target.value) } })} />
  </label>)
}

function CustomsFields({ form, onChange }: ShipmentFieldsProps) {
  if (draftShipmentType(form) !== 'INTERNATIONAL') return null
  const customs = form.customs ?? emptyCustoms
  const updateCustoms = (changes: Partial<CustomsDeclaration>) => onChange({ customs: { ...customs, ...changes } })
  return <fieldset className="rate-fieldset shipment-fieldset">
      <legend>Customs declaration</legend>
      <div className="form-grid">
        <label>Product description <input required maxLength={250} value={customs.description}
          onChange={(event) => updateCustoms({ description: event.target.value })} /></label>
        <label>HS code <input required inputMode="numeric" pattern="[0-9]{6,10}" maxLength={10} value={customs.hsCode}
          onChange={(event) => updateCustoms({ hsCode: event.target.value })} /></label>
        <label>Country of origin (two-letter code) <input required pattern="[A-Za-z]{2}" maxLength={2} value={customs.countryOfOrigin}
          onChange={(event) => updateCustoms({ countryOfOrigin: event.target.value.toUpperCase() })} /></label>
        <label>Total declared product value <input required type="number" min={0.001} step="any" value={customs.declaredValue || ''}
          onChange={(event) => updateCustoms({ declaredValue: Number(event.target.value) })} /></label>
        <label>Declared value currency <input required pattern="[A-Za-z]{3}" maxLength={3} value={customs.currency}
          onChange={(event) => updateCustoms({ currency: event.target.value.toUpperCase() })} /></label>
        <label>Shipment purpose <select required value={customs.purpose} onChange={(event) => updateCustoms({ purpose: event.target.value })}>
          <option value="">Select purpose</option>
          {['Sale', 'Gift', 'Sample', 'Return', 'Personal'].map((purpose) => <option key={purpose} value={purpose.toUpperCase()}>{purpose}</option>)}
        </select></label>
        <label>Incoterm (where required) <select value={customs.incoterm ?? ''} onChange={(event) => updateCustoms({ incoterm: event.target.value })}>
          <option value="">Select Incoterm</option>
          {incoterms.map((term) => <option key={term}>{term}</option>)}
        </select></label>
        {([['senderTaxId', 'Sender tax ID'], ['receiverTaxId', 'Receiver tax ID'], ['customsReference', 'Customs identification or reference']] as const)
          .map(([key, label]) => <label key={key}>{label} (where required)
            <input maxLength={80} value={customs[key] ?? ''} onChange={(event) => updateCustoms({ [key]: event.target.value })} />
          </label>)}
      </div>
    </fieldset>
}

export default function ShipmentFields({ form, sellerId, onChange }: ShipmentFieldsProps & { sellerId?: string }) {
  const type = draftShipmentType(form)
  return <>
    <ShippingAddressFields form={form} onChange={onChange} />
    <p role="status">Shipment type · {type ? shipmentTypeLabel(type) : 'Enter both country codes'}</p>
    <ProductPicker key={sellerId ?? ''} sellerId={sellerId} value={form.productId}
      onChange={(productId) => onChange({ productId })} />
    <fieldset className="rate-fieldset shipment-fieldset">
      <legend>Product quantity and package dimensions</legend>
      <div className="form-grid">
        <ProductQuantityField form={form} onChange={onChange} />
        <PackageDimensionFields form={form} onChange={onChange} />
      </div>
    </fieldset>
    <CustomsFields form={form} onChange={onChange} />
  </>
}
