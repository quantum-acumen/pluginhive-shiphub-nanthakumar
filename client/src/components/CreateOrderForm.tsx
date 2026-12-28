import type { Seller } from '../api/references'
import type { useCreateOrderForm } from '../hooks/useCreateOrderForm'
import { shipmentTypeLabel } from '../utils/shipmentDraft'
import ErrorMessage from './common/ErrorMessage'
import { PackageDimensionFields, ProductPicker, ProductQuantityField, ShippingAddressFields } from './ShipmentFields'

interface CreateOrderFormProps {
  isAdmin: boolean
  activeSellers: Seller[]
  assignedSellerId: string
  onSellerChange: (id: string) => void
  sellerId: string | null | undefined
  draft: ReturnType<typeof useCreateOrderForm>
}

export default function CreateOrderForm({ isAdmin, activeSellers, assignedSellerId, onSellerChange, sellerId, draft }: CreateOrderFormProps) {
  const { submitOrder, setCreateError, form, updateForm, formErrors, draftType, createError, availability,
    closeCreate, createLoading, checkingAvailability, checkDraftAvailability } = draft
  return (
    <form className="order-create-form" onSubmit={submitOrder}
      onInvalid={() => setCreateError('Check the required order, address and package fields.')}>
      <h2>Create Order</h2>
      <section className="order-form-card" aria-labelledby="create-order-details">
        <h3 id="create-order-details">Order Details</h3>
        <div className="form-grid order-details-grid" data-admin={isAdmin}>
          {isAdmin && (
            <label htmlFor="order-seller">
              <span>Seller<span className="order-field-required" aria-hidden="true"> *</span></span>
              <select id="order-seller" required value={assignedSellerId} onChange={(event) => onSellerChange(event.target.value)}>
                <option value="" disabled>Select an active seller</option>
                {activeSellers.map((seller) => (
                  <option key={seller.id} value={seller.id}>{seller.name} ({seller.email})</option>
                ))}
              </select>
            </label>
          )}
          <ProductPicker key={isAdmin ? assignedSellerId : sellerId} compact
            sellerId={isAdmin ? assignedSellerId : sellerId ?? undefined} value={form.productId}
            onChange={(productId) => updateForm({ productId })} />
          <label htmlFor="order-shipment-date">
            <span>Shipment date<span className="order-field-required" aria-hidden="true"> *</span></span>
            <input id="order-shipment-date" required type="date" value={form.shipmentDate}
              aria-invalid={Boolean(formErrors.shipmentDate)}
              aria-describedby={formErrors.shipmentDate ? 'shipment-date-error' : undefined}
              onChange={(event) => updateForm({ shipmentDate: event.target.value })} />
            {formErrors.shipmentDate && <span className="field-error" id="shipment-date-error">{formErrors.shipmentDate}</span>}
          </label>
          <div className="order-shipment-type">
            <span id="create-shipment-type">Shipment type</span>
            <div className="order-shipment-options" role="status" aria-labelledby="create-shipment-type">
              {(['DOMESTIC', 'INTERNATIONAL'] as const).map((type) => {
                const active = draftType === type
                return <span key={type} data-active={active} aria-hidden={!active}>
                  {shipmentTypeLabel(type)}
                </span>
              })}
              {!draftType && <span className="order-type-announcement">Enter both country codes to determine the shipment type.</span>}
            </div>
          </div>
        </div>
        <div className="form-grid order-details-grid order-details-secondary">
          <label htmlFor="order-customer-name">
            <span>Customer name<span className="order-field-required" aria-hidden="true"> *</span></span>
            <input id="order-customer-name" required maxLength={120} value={form.customerName}
              aria-invalid={Boolean(formErrors.customerName)}
              aria-describedby={formErrors.customerName ? 'customer-name-error' : undefined}
              onChange={(event) => updateForm({ customerName: event.target.value })} />
            {formErrors.customerName && <span className="field-error" id="customer-name-error">{formErrors.customerName}</span>}
          </label>
          <ProductQuantityField form={form} onChange={updateForm} requiredMark />
          <label htmlFor="order-estimated-delivery">
            <span>Estimated delivery<span className="order-field-required" aria-hidden="true"> *</span></span>
            <input id="order-estimated-delivery" required type="date" min={form.shipmentDate}
              value={form.estimatedDelivery} aria-invalid={Boolean(formErrors.estimatedDelivery)}
              aria-describedby={formErrors.estimatedDelivery ? 'estimated-delivery-error' : undefined}
              onChange={(event) => updateForm({ estimatedDelivery: event.target.value })} />
            {formErrors.estimatedDelivery && <span className="field-error" id="estimated-delivery-error">{formErrors.estimatedDelivery}</span>}
          </label>
        </div>
      </section>

      <section className="order-form-card" aria-labelledby="create-shipping-addresses">
        <h3 id="create-shipping-addresses">Shipping Addresses</h3>
        <div className="order-address-grid">
          <ShippingAddressFields form={form} onChange={updateForm} cards />
        </div>
      </section>

      <section className="order-form-card" aria-labelledby="create-package-details">
        <h3 id="create-package-details">Package Details</h3>
        <div className="form-grid order-package-grid">
          <div className="order-package-count">
            <label htmlFor="order-package-count">
              <span>Packages<span className="order-field-required" aria-hidden="true"> *</span></span>
            </label>
            <div className="order-package-stepper">
              <button type="button" aria-label="Decrease package count" disabled={form.packageCount <= 1}
                onClick={() => updateForm({ packageCount: Math.max(1, form.packageCount - 1) })}>−</button>
              <input id="order-package-count" required type="number" min="1" step="1" value={form.packageCount}
                aria-invalid={Boolean(formErrors.packageCount)}
                aria-describedby={formErrors.packageCount ? 'package-count-error' : undefined}
                onChange={(event) => updateForm({ packageCount: Number(event.target.value) })} />
              <button type="button" aria-label="Increase package count"
                onClick={() => updateForm({ packageCount: form.packageCount + 1 })}>+</button>
            </div>
            {formErrors.packageCount && <span className="field-error" id="package-count-error">{formErrors.packageCount}</span>}
          </div>
          <label htmlFor="order-weight">
            <span>Total weight (kg)<span className="order-field-required" aria-hidden="true"> *</span></span>
            <input id="order-weight" required type="number" min="0.01" step="0.01" value={form.weightKg}
              aria-invalid={Boolean(formErrors.weightKg)}
              aria-describedby={formErrors.weightKg ? 'weight-error' : undefined}
              onChange={(event) => updateForm({ weightKg: Number(event.target.value) })} />
            {formErrors.weightKg && <span className="field-error" id="weight-error">{formErrors.weightKg}</span>}
          </label>
          <PackageDimensionFields form={form} onChange={updateForm} requiredMark />
        </div>
      </section>

      <ErrorMessage message={createError} />
      {availability?.tone === 'error' && <ErrorMessage message={availability.text} />}
      {availability?.tone === 'ok' && <p role="status">{availability.text}</p>}
      <div className="form-actions">
        <button className="secondary-button" type="button" disabled={createLoading} onClick={closeCreate}>Cancel</button>
        <button className="secondary-button" type="button" disabled={checkingAvailability || createLoading}
          onClick={() => void checkDraftAvailability()}>{checkingAvailability ? 'Checking…' : 'Check service availability'}</button>
        <button className="create-button" type="submit" disabled={createLoading}>
          {createLoading ? 'Creating…' : 'Create order'}
        </button>
      </div>
    </form>
  )
}
