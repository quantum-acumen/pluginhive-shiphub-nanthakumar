import { useEffect, useRef, useState } from 'react'
import type { CreateOrderInput, ShippingAddress } from '../types/order'
import { addSellerProduct, getSellerProducts } from '../api/orders'
import type { SellerProduct } from '../api/orders'
import { errorMessage } from '../utils/errorHandler'
import ErrorMessage from './common/ErrorMessage'
import IndianLocationFields from './IndianLocationFields'
import { defaultPackageDimensions, countriesDiffer, domesticRouteMessage } from '../utils/shipmentDraft'

const emptyAddress: ShippingAddress = { name: '', street: '', city: '', region: '', postalCode: '', countryCode: 'IN' }
const dimensions = [['lengthCm', 'Length'], ['widthCm', 'Width'], ['heightCm', 'Height']] as const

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
  const indian = value.countryCode === 'IN'
  const orderedFields = indian ? [fields[0], fields[5], fields[1]] : role ? [fields[0], fields[5], ...fields.slice(1, 5)] : fields
  const inputs = <div className={role ? 'form-grid order-address-fields' : 'form-grid'}>
    {orderedFields.map(([key, label, maxLength, required]) => <label key={key} data-field={key}>
      <span>{label}{role && required && <span className="order-field-required" aria-hidden="true"> *</span>}</span>
      <input required={required} maxLength={maxLength} value={value[key] ?? ''}
        pattern={key === 'countryCode' ? '[A-Za-z]{2}' : role && required ? '.*\\S.*' : undefined}
        placeholder={role && key === 'countryCode' ? 'e.g. IN' : undefined}
        onChange={(event) => {
          if (key === 'countryCode') {
            onChange({ ...value, countryCode: event.target.value.toUpperCase(), city: '', region: '', postalCode: '', locality: undefined })
          } else onChange({ ...value, [key]: event.target.value })
        }} />
    </label>)}
    {indian && <IndianLocationFields value={value} onChange={onChange} />}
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
    getSellerProducts(sellerId, revision).then((items) => {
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
    {adding && <button type="button" className="secondary-button" aria-label={compact ? 'Cancel adding product' : undefined}
      disabled={saving} onClick={() => setAdding(false)}>Cancel</button>}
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

export default function ShipmentFields({ form, sellerId, onChange }: ShipmentFieldsProps & { sellerId?: string }) {
  return <>
    <ShippingAddressFields form={form} onChange={onChange} />
    <p role="status">{countriesDiffer(form) ? domesticRouteMessage : 'Domestic shipping'}</p>
    <ProductPicker key={sellerId ?? ''} sellerId={sellerId} value={form.productId}
      onChange={(productId) => onChange({ productId })} />
    <fieldset className="rate-fieldset shipment-fieldset">
      <legend>Product quantity and package dimensions</legend>
      <div className="form-grid">
        <ProductQuantityField form={form} onChange={onChange} />
        <PackageDimensionFields form={form} onChange={onChange} />
      </div>
    </fieldset>
  </>
}
