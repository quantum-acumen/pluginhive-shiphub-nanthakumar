import ShipmentFields from './ShipmentFields'
import { countriesDiffer, domesticRouteMessage, shipmentDraftInput } from '../utils/shipmentDraft'
import ErrorMessage from './common/ErrorMessage'
import { ApiError, errorMessage, fieldErrorsFor } from '../utils/errorHandler'
import { memo, useState } from 'react'
import type { FormEvent } from 'react'
import { updateOrder } from '../api/orders'
import type { CreateOrderInput, ShippingOrder } from '../types/order'

interface AdminOrderEditFormProps {
  order: ShippingOrder
  onCancel: () => void
  onUpdated: (order: ShippingOrder) => void
  onLabelGenerated: (orderId: string) => void
}

function AdminOrderEditForm({
  order,
  onCancel,
  onUpdated,
  onLabelGenerated,
}: AdminOrderEditFormProps) {
  const [form, setForm] = useState<CreateOrderInput>({
    customerName: order.customerName,
    productName: order.productName,
    productCategory: order.productCategory ?? '',
    origin: order.origin,
    destination: order.destination,
    shipmentDate: order.shipmentDate,
    estimatedDelivery: order.estimatedDelivery,
    packageCount: order.packageCount,
    weightKg: order.weightKg,
    ...(order.shipmentType ? {
      senderAddress: order.senderAddress, receiverAddress: order.receiverAddress,
      productId: order.productId, productQuantity: order.productQuantity,
      dimensions: order.dimensions,
    } : {}),
  })
  const [errors, setErrors] = useState<Partial<Record<keyof CreateOrderInput, string>>>({})
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (order.shippingLabelGenerated || saving) return
    setError(null)
    const nextErrors: Partial<Record<keyof CreateOrderInput, string>> = {}
    for (const field of ['customerName', 'origin', 'destination'] as const) {
      if (!form[field].trim()) nextErrors[field] = 'This field is required.'
    }
    if (form.estimatedDelivery < form.shipmentDate) {
      nextErrors.estimatedDelivery = 'Delivery cannot be before the shipment date.'
    }
    if (!Number.isSafeInteger(form.packageCount) || form.packageCount < 1) {
      nextErrors.packageCount = 'Enter at least one package.'
    }
    if (!Number.isFinite(form.weightKg) || form.weightKg < 0.01) {
      nextErrors.weightKg = 'Enter a weight of at least 0.01 kg.'
    }
    setErrors(nextErrors)
    if (Object.keys(nextErrors).length) return

    if (countriesDiffer(form)) {
      setError(domesticRouteMessage)
      return
    }
    setSaving(true)
    try {
      // Order Update Step 01 -> Submit the edited draft and hand the server's saved order back to the dashboard.
      onUpdated(await updateOrder(order.id, shipmentDraftInput({ ...form, productCategory: form.productCategory?.trim() || null })))
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === 'ORDER_LABEL_ALREADY_GENERATED') {
        onLabelGenerated(order.id)
        return
      }
      setErrors(fieldErrorsFor(cause, Object.keys(form) as (keyof CreateOrderInput)[]))
      setError(errorMessage(cause, 'Unable to update order.'))
    } finally {
      setSaving(false)
    }
  }

  const field = (
    key: 'customerName' | 'productCategory' | 'origin' | 'destination' | 'shipmentDate' | 'estimatedDelivery' | 'packageCount' | 'weightKg',
    label: string,
    type: 'text' | 'date' | 'number' = 'text',
    options: { min?: string; step?: string; maxLength?: number; optional?: boolean } = {},
  ) => (
    <label key={key} htmlFor={`edit-${order.id}-${key}`}>
      {label}
      <input
        id={`edit-${order.id}-${key}`}
        type={type}
        required={!options.optional}
        min={options.min}
        step={options.step}
        maxLength={options.maxLength}
        aria-invalid={Boolean(errors[key])}
        value={form[key] ?? ''}
        onChange={(event) => {
          const value =
            type === 'number' ? Number(event.target.value) : event.target.value
          setForm((current) => ({ ...current, [key]: value }))
          setErrors((current) => ({ ...current, [key]: undefined }))
        }}
      />
      {errors[key] && <span className="field-error">{errors[key]}</span>}
    </label>
  )

  return (
    <form className="create-form" onSubmit={submit} onInvalid={() => setError('Check the required order and address fields.')}>
      <h2>Edit order details</h2>
      <div className="form-grid">
        {field('customerName', 'Customer name', 'text', { maxLength: 120 })}
        {!order.shipmentType && <>
          {field('productCategory', 'Product category', 'text', { maxLength: 120, optional: true })}
          {field('origin', 'Origin', 'text', { maxLength: 120 })}
          {field('destination', 'Destination', 'text', { maxLength: 120 })}
        </>}
        {field('shipmentDate', 'Shipment date', 'date')}
        {field('estimatedDelivery', 'Estimated delivery', 'date')}
        {field('packageCount', 'Packages', 'number', { min: '1', step: '1' })}
        {field('weightKg', 'Total weight (kg)', 'number', { min: '0.01', step: '0.01' })}
      </div>
      {order.shipmentType && <ShipmentFields form={form} sellerId={order.sellerId}
        onChange={(changes) => setForm((current) => ({ ...current, ...changes }))} />}
      {error && <ErrorMessage message={error} />}
      <div className="form-actions">
        <button className="create-button" type="submit" disabled={saving}>
          {saving ? 'Saving…' : 'Save changes'}
        </button>
        <button
          className="secondary-button"
          type="button"
          disabled={saving}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </form>
  )
}

export default memo(AdminOrderEditForm)
