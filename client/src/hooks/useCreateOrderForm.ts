import { useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { toast } from 'react-toastify'
import { createOrder as createOrderRequest } from '../api/orders'
import { request } from '../api/request'
import type { CreateOrderInput, ShippingOrder } from '../types/order'
import { ApiError, errorMessage, fieldErrorsFor } from '../utils/errorHandler'
import { countriesDiffer, defaultPackageDimensions, domesticRouteMessage } from '../utils/shipmentDraft'

type OrderFieldErrors = Partial<Record<keyof CreateOrderInput, string>>

function validateOrderForm(form: CreateOrderInput): OrderFieldErrors {
  const errors: OrderFieldErrors = {}
  for (const field of ['customerName', 'origin', 'destination'] as const) {
    if (!form[field].trim()) errors[field] = 'This field is required.'
  }
  if (form.estimatedDelivery < form.shipmentDate) {
    errors.estimatedDelivery = 'Delivery cannot be before the shipment date.'
  }
  if (!Number.isSafeInteger(form.packageCount) || form.packageCount < 1) {
    errors.packageCount = 'Enter at least one package.'
  }
  if (!Number.isFinite(form.weightKg) || form.weightKg < 0.01) {
    errors.weightKg = 'Enter a weight of at least 0.01 kg.'
  }
  return errors
}

function dateOffset(days: number): string {
  const date = new Date()
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function emptyOrderForm(): CreateOrderInput {
  return {
    customerName: '',
    origin: '',
    destination: '',
    shipmentDate: dateOffset(0),
    estimatedDelivery: dateOffset(2),
    packageCount: 1,
    weightKg: 1,
    productQuantity: 1,
    dimensions: defaultPackageDimensions,
  }
}

export function useCreateOrderForm(isAdmin: boolean, assignedSellerId: string, onCreated: (order: ShippingOrder) => void) {
  const [createOpen, setCreateOpen] = useState(false)
  const [createLoading, setCreateLoading] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [formErrors, setFormErrors] = useState<OrderFieldErrors>({})
  const [form, setForm] = useState<CreateOrderInput>(emptyOrderForm)
  const [availability, setAvailability] = useState<{ tone: 'ok' | 'error'; text: string }>()
  const [checkingAvailability, setCheckingAvailability] = useState(false)
  const availabilityRequest = useRef(0)
  const submissionKey = useRef<string | null>(null)

  function closeCreate() {
    setCreateOpen(false)
    setCreateError(null)
  }

  function toggleCreate() {
    setCreateOpen((open) => !open)
    setCreateError(null)
  }

  const updateForm = (changes: Partial<CreateOrderInput>) => {
    availabilityRequest.current++
    setAvailability(undefined)
    setCheckingAvailability(false)
    setForm((current) => ({ ...current, ...changes }))
    setFormErrors((current) => {
      const changedFields = Object.keys(changes) as (keyof CreateOrderInput)[]
      if (!changedFields.some((field) => Object.hasOwn(current, field))) return current
      const next = { ...current }
      for (const field of changedFields) {
        delete next[field]
      }
      return next
    })
    submissionKey.current = null
  }

  async function checkDraftAvailability() {
    if (countriesDiffer(form)) {
      setAvailability({ tone: 'error', text: domesticRouteMessage })
      return
    }
    if (!form.senderAddress?.countryCode || !form.receiverAddress?.countryCode || !form.dimensions) {
      setAvailability({ tone: 'error', text: 'Enter both addresses and package dimensions first.' })
      return
    }
    const version = ++availabilityRequest.current
    setCheckingAvailability(true)
    setAvailability(undefined)
    try {
      const { services, unavailableCarriers } = await request<{
        services: { carrierName: string; serviceName: string }[]
        unavailableCarriers: { reason: string }[]
      }>('/api/v1/service-availability', {
        method: 'POST',
        body: JSON.stringify({
          origin: form.senderAddress.city, destination: form.receiverAddress.city,
          senderCountryCode: form.senderAddress.countryCode, receiverCountryCode: form.receiverAddress.countryCode,
          originPostalCode: form.senderAddress.postalCode || undefined, destinationPostalCode: form.receiverAddress.postalCode || undefined,
          ...(isAdmin ? { sellerId: assignedSellerId } : {}),
          productId: form.productId,
          dimensions: form.dimensions, weightKg: form.weightKg, packageCount: form.packageCount, shipmentType: 'DOMESTIC',
        }),
      })
      if (version !== availabilityRequest.current) return
      const reasons: Record<string, string> = {
        unsupported_origin: 'Unsupported origin.', unsupported_destination: 'Unsupported destination.',
        unsupported_shipment_type: 'Unsupported shipment type.', unsupported_weight: 'The package exceeds the maximum weight.',
        unsupported_dimensions: 'The package exceeds the maximum dimensions.', unavailable: 'A carrier is temporarily unavailable.',
      }
      const explanations = [...new Set(unavailableCarriers.flatMap(({ reason }) => reasons[reason] ? [reasons[reason]] : []))]
      setAvailability(services.length
        ? { tone: 'ok', text: [...new Set(services.map(({ carrierName, serviceName }) => `${carrierName} · ${serviceName}`))].join('; ') }
        : { tone: 'error', text: explanations.join(' ') || 'No eligible carrier services.' })
    } catch (cause) {
      if (version === availabilityRequest.current) setAvailability({ tone: 'error', text: errorMessage(cause, 'Could not check service availability.') })
    } finally {
      if (version === availabilityRequest.current) setCheckingAvailability(false)
    }
  }

  // Order Step 01 -> Submitting the create form runs this handler. The submit button is disabled while createLoading is true.
  const submitOrder = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setCreateError(null)
    // Order Step 02 -> Report field errors locally and require an active seller selection for an Admin submission.
    const validationErrors = validateOrderForm(form)
    setFormErrors(validationErrors)
    if (isAdmin && !assignedSellerId) {
      setCreateError('Please select an active seller before creating the order.')
      return
    }
    if (Object.keys(validationErrors).length > 0) return

    if (countriesDiffer(form)) {
      setCreateError(domesticRouteMessage)
      return
    }
    setCreateLoading(true)

    try {
      // Order Step 03 -> Generate one UUID for this submission and retain it for a manual retry while the draft stays mounted.
      submissionKey.current ??= crypto.randomUUID()
      // Order Step 04A -> Pass the UUID and validated draft to the GraphQL client.
      const order = await createOrderRequest(
        form,
        submissionKey.current,
        isAdmin ? assignedSellerId : undefined,
      )
      onCreated(order)
      setCreateOpen(false)
      // Order Step 16A.4 -> Reset the successful draft and release its key for the next order.
      setForm(emptyOrderForm())
      submissionKey.current = null

      toast.success(`Order ${order.orderNumber} created successfully.`)

    } catch (cause: unknown) {
      // Order Failure -> Display validation or request errors. An unchanged draft retains its key even if the response was lost.
      setFormErrors(fieldErrorsFor(cause, Object.keys(form) as (keyof CreateOrderInput)[]))
      if (cause instanceof ApiError && cause.code === 'SELLER_ACCOUNT_INACTIVE') {
        setCreateError(
          'Unable to create order: the selected seller account is inactive. Reactivate the seller in the Sellers tab, then try again.',
        )
      } else {
        setCreateError(
          errorMessage(cause, 'Unable to create order.'),
        )
      }
    } finally {
      setCreateLoading(false)
    }
  }

  return { createOpen, createLoading, createError, setCreateOpen, setCreateError, closeCreate, toggleCreate,
    formErrors, form,  availability, checkingAvailability, updateForm, checkDraftAvailability, submitOrder }
}
