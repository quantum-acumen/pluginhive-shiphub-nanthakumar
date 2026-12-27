import mongoose from 'mongoose'
import { HttpError } from '../errors.js'
import { createCircuitBreaker } from './circuitBreaker.js'
import { logger } from '../logger.js'
import { recordCarrierAvailability } from '../../observability/metrics.js'
import { sortRates } from './rateMoney.js'

import { validateCustoms, validateDimensions } from './shipmentDetails.js'
import { carrierRejection, requireAvailableServices } from './carrierCapabilities.js'

export function createRateService({ orderService, carrierClient, listPermittedCarriers, baseRates, quoteCache }) {
  const breakers = new Map()

  function breakerFor(code) {
    if (!breakers.has(code)) breakers.set(code, createCircuitBreaker({
      threshold: 3,
      resetAfterMs: 15000,
      onStateChange: (state) => logger.warn('Carrier rate circuit state changed', { carrierCode: code, outcome: 'circuit_state', state }),
    }))
    return breakers.get(code)
  }

  async function permittedCarriers(sellerId) {
    const permitted = (await listPermittedCarriers(sellerId)).filter(({ isActive }) => isActive !== false)
    if (!permitted.length) {
      throw new HttpError(409, 'NO_ACTIVE_CARRIERS', 'No active carriers are assigned to this seller. Contact an administrator to request access.')
    }
    return permitted
  }

  async function checkAvailability(shipment, carrierCode) {
    await breakerFor(carrierCode).execute(async () => {
      try {
        await carrierClient.checkCarrierAvailability(shipment, carrierCode)
      } catch (error) {
        if (!(error.status >= 500 || error.name === 'TimeoutError')) throw error
        await new Promise((resolve) => setTimeout(resolve, 100))
        await carrierClient.checkCarrierAvailability(shipment, carrierCode)
      }
    })
  }

  async function getOrderShipment(id, dimensionsInput, sellerId) {
    if (!mongoose.isObjectIdOrHexString(id)) {
      throw new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a valid identifier.')
    }
    const order = await orderService.getOrder(id, undefined, sellerId)
    if (order.status !== 'Pending') {
      throw new HttpError(
        409,
        'ORDER_NOT_RATEABLE',
        'Carrier rates are only available for pending orders.',
      )
    }
    const dimensions = validateDimensions(order.dimensions ?? dimensionsInput)
    return {
      order,
      shipment: {
        origin: order.origin,
        ...(order.senderAddress?.postalCode ? { originPostalCode: order.senderAddress.postalCode } : {}),
        ...(order.receiverAddress?.postalCode ? { destinationPostalCode: order.receiverAddress.postalCode } : {}),
        destination: order.destination,
        packageCount: order.packageCount,
        weightKg: order.weightKg,
        dimensions,
        ...(order.productCategory ? { productCategory: order.productCategory } : {}),
        ...(order.shipmentType ? {
          shipmentType: order.shipmentType,
          senderCountryCode: order.senderCountryCode,
          receiverCountryCode: order.receiverCountryCode,
          ...(order.shipmentType === 'INTERNATIONAL' ? { customs: validateCustoms(order.customs, order.productQuantity) } : {}),
        } : {}),
      },
    }
  }

  async function authorizedRates(order, shipment, comparing = false) {
    // Service Availability Step 01 -> Load assigned active carriers and enforce route, package and product limits.
    const permitted = await permittedCarriers(order.sellerId)
    const rejected = permitted.flatMap((carrier) => {
      const reason = carrierRejection(carrier, shipment)
      return reason ? [{ carrierCode: carrier.code, reason }] : []
    })
    const carriers = permitted.filter(({ code }) => !rejected.some(({ carrierCode }) => carrierCode === code))
    const catalog = carriers.length ? await baseRates.configuredCarriers(carriers.map(({ code }) => code)) : new Map()
    if (carriers.length && ![...catalog.values()].some((rates) => rates.length)) {
      throw new HttpError(409, 'NO_CARRIER_RATE_INTEGRATIONS', 'The carriers assigned to this seller do not have a rate integration configured.')
    }
    const carrierRequest = { ...shipment }
    delete carrierRequest.customs
    const cacheScopes = new Map()
    const day = comparing && quoteCache ? baseRates.quoteDay() : undefined
    const results = await Promise.all(carriers.map(async (carrier) => {
      const configurations = (catalog.get(carrier.code) ?? []).filter(({ shipmentType }) =>
        (shipmentType ?? 'DOMESTIC') === (shipment.shipmentType ?? 'DOMESTIC'))
      let result
      try {
        const scope = day ? quoteCache.forCarrier({ order, carrier, shipment, day, configurations }) : undefined
        if (scope) cacheScopes.set(carrier.code, scope)
        result = baseRates.quote(carrier, configurations, shipment, { day, cachedQuotes: await scope?.load() })
      } catch (error) {
        logger.error('Configured rate calculation failed', { carrierCode: carrier.code, error })
        return { rates: [], unavailableCarriers: [{ carrierCode: carrier.code, reason: 'rate_calculation_failed' }] }
      }
      if (!result.rates.length) return result
      try {
        await checkAvailability(carrierRequest, carrier.code)
        return result
      } catch (error) {
        const reason = error.code === 'CARRIER_CIRCUIT_OPEN' ? 'circuit_open' : 'unavailable'
        recordCarrierAvailability(reason)
        return { rates: [], unavailableCarriers: [...result.unavailableCarriers, { carrierCode: carrier.code, reason }] }
      }
    }))
    // Service Availability Step 02 -> Check the current assignment and service policy again before returning quotes.
    const current = new Map((await permittedCarriers(order.sellerId)).map((carrier) => [carrier.code, carrier]))
    const attemptedFailures = results.flatMap((item) => item.unavailableCarriers).filter(({ carrierCode }) => current.has(carrierCode))
    const unavailableCarriers = [...rejected.filter(({ carrierCode }) => current.has(carrierCode)), ...attemptedFailures]
    const rates = results.flatMap((item) => item.rates).filter(({ carrierCode, serviceName }) => {
      const carrier = current.get(carrierCode)
      if (!carrier) return false
      const reason = carrierRejection(carrier, shipment, serviceName)
      if (reason) unavailableCarriers.push({ carrierCode, serviceName, reason })
      return !reason
    })
    const technical = ['unavailable', 'circuit_open', 'rate_calculation_failed']
    if (!rates.length && attemptedFailures.length && attemptedFailures.every(({ reason }) => technical.includes(reason))) {
      if (attemptedFailures.some(({ reason }) => reason === 'rate_calculation_failed')) {
        throw new HttpError(503, 'RATE_CALCULATION_FAILED', 'Carrier rates could not be calculated. Please try again or contact an administrator.')
      }
      throw new HttpError(503, 'ALL_CARRIERS_UNAVAILABLE', 'All carrier rate services are currently unavailable. Please try again shortly.')
    }
    if (comparing && !rates.length && shipment.shipmentType) requireAvailableServices(unavailableCarriers)
    if (cacheScopes.size) {
      await Promise.all([...cacheScopes].map(([code, scope]) => scope.store(rates.filter(({ carrierCode }) => carrierCode === code))))
    }
    return { rates: rates.sort(sortRates), unavailableCarriers }
  }

  async function availability(shipment, sellerId) {
    // Reuse the live carrier, catalog, and seller eligibility checks used for quotes.
    const { rates, unavailableCarriers } = await authorizedRates({ sellerId }, shipment)
    return { services: rates.map(({ carrierCode, carrierName, serviceName }) => ({ carrierCode, carrierName, serviceName })), unavailableCarriers }
  }

  return {
    availability,
    async requireAvailability(shipment, sellerId) {
      const result = await availability({
        ...shipment,
        originPostalCode: shipment.senderAddress?.postalCode,
        destinationPostalCode: shipment.receiverAddress?.postalCode,
      }, sellerId)
      if (!result.services.length) requireAvailableServices(result.unavailableCarriers)
    },
    async validateForLabel(order) {
      const { shipment } = await getOrderShipment(order.id, order.selectedRate.dimensions, order.sellerId)
      const { rates } = await authorizedRates(order, shipment)
      if (!rates.some(({ rateId }) => rateId === order.selectedRate.rateId)) {
        throw new HttpError(409, 'RATE_UNAVAILABLE', 'The selected rate changed. Compare rates again before generating a label.')
      }
    },
    async getRates(orderId, dimensions, sellerId) {
      // Rate Comparison Step 03 -> Validate dimensions and load the Pending order under the request's seller scope.
      const { order, shipment } = await getOrderShipment(orderId, dimensions, sellerId)
      return authorizedRates(order, shipment, true)
    },
    // Rate Selection Step 03 -> Validate the rate identifier and reconstruct the shipment using the persisted order.
    async selectRate(orderId, input, sellerId) {
      if (
        !input ||
        typeof input !== 'object' ||
        typeof input.rateId !== 'string' ||
        !/^RATE-[\da-f]{16}$/i.test(input.rateId)
      ) {
        throw new HttpError(400, 'INVALID_RATE', 'rateId must be a valid carrier rate identifier.')
      }
      const { order, shipment } = await getOrderShipment(
        orderId,
        input.dimensions,
        sellerId,
      )
      // Rate Selection Step 04 -> Recheck permitted quotes and reject a stale or unavailable rate ID.
      const { rates } = await authorizedRates(order, shipment)
      const selected = rates.find(({ rateId }) => rateId === input.rateId)
      if (!selected) {
        throw new HttpError(
          409,
          'RATE_UNAVAILABLE',
          'Rate updated, please compare again.',
        )
      }
      return orderService.selectOrderRate(
        order.id,
        {
          ...selected,
          pricingBreakdown: selected.pricingBreakdown ?? { baseRate: selected.price, total: selected.price },
          dimensions: shipment.dimensions,
          selectedAt: new Date().toISOString(),
        },
        sellerId ?? order.sellerId,
        undefined,
        order,
      )
    },
  }
}
