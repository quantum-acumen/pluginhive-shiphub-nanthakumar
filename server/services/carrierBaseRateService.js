import { createHash, randomUUID } from 'node:crypto'
import { carrierProfiles } from '../../carrier-mock/rateCards.js'
import { HttpError, notFound } from '../errors.js'
import { isValidDate } from '../utils/commons.js'
import { referenceIdPattern } from '../utils/regex.js'
import { parseOrderListQuery } from '../utils/validations.js'
import { calculateCarrierBaseRate, normalizeRateText, validateCarrierRateConfiguration, validateRateShipment } from './carrierRatePricing.js'
import { carrierRejection } from './carrierCapabilities.js'
import { rateCurrencies } from './rateMoney.js'

const profiles = new Map(carrierProfiles.map((profile) => [profile.code, profile]))
const dayOf = (date) => date.toISOString().slice(0, 10)
const unavailable = () => notFound('Carrier rate configuration')
const changed = () => new HttpError(409, 'CARRIER_RATE_CHANGED', 'This rate configuration changed. Reload and try again.')

function requireConfigurationId(id) {
  if (!referenceIdPattern.test(id)) throw unavailable()
}

function overlaps(left, right) {
  return (left.shipmentType ?? 'DOMESTIC') === (right.shipmentType ?? 'DOMESTIC') &&
    left.isActive && right.isActive && normalizeRateText(left.serviceName) === normalizeRateText(right.serviceName) &&
    normalizeRateText(left.zone) === normalizeRateText(right.zone) &&
    (!left.effectiveEnd || right.effectiveStart <= left.effectiveEnd) &&
    (!right.effectiveEnd || left.effectiveStart <= right.effectiveEnd)
}

export function createCarrierBaseRateService({ repository, referenceService, now = () => new Date() }) {
  async function carrierFor(carrierId) {
    const carrier = await referenceService.getCarrier(carrierId)
    if (!profiles.has(carrier.code)) throw new HttpError(409, 'NO_RATE_INTEGRATION', 'This carrier has no rate integration.')
    return carrier
  }

  async function save(carrier, input, actor, id, statusOnly = false) {
    if (id) {
      requireConfigurationId(id)
      if (!Number.isSafeInteger(input?.revision) || input.revision < 1) throw changed()
    }
    const validated = statusOnly ? null : validateCarrierRateConfiguration(input)
    if (statusOnly && typeof input?.isActive !== 'boolean') {
      throw new HttpError(400, 'INVALID_CARRIER_RATE_CONFIGURATION', 'Select a rate configuration status.')
    }
    if (!id) await repository.ensure(profiles.get(carrier.code))
    // The parent version protects the date-overlap check and the history append across concurrent edits.
    const card = await repository.get(carrier.code)
    if (!card) throw unavailable()
    const configurations = card?.configurations ?? []
    const index = id ? configurations.findIndex((configuration) => configuration.id === id) : -1
    if (id && index === -1) throw unavailable()
    const previous = configurations[index]
    if (previous && previous.revision !== input.revision) throw changed()
    const timestamp = now()
    const configuration = {
      ...(statusOnly ? { ...previous, isActive: input.isActive } : validated),
      id: previous?.id ?? randomUUID(), revision: (previous?.revision ?? 0) + 1,
      createdAt: previous?.createdAt ?? timestamp, createdBy: previous?.createdBy ?? actor,
      updatedAt: timestamp, updatedBy: actor,
    }
    if (configurations.some((existing) => existing.id !== configuration.id && overlaps(existing, configuration))) {
      throw new HttpError(409, 'DUPLICATE_CARRIER_RATE', 'Active rates for this service and zone overlap.')
    }
    if (!await repository.commit(carrier.code, card.configurationVersion, configuration, index, {
      configurationId: configuration.id, revision: configuration.revision, actor, changedAt: timestamp, after: configuration,
    })) throw changed()
    return configuration
  }

  return {
    async defaultCard(carrierId) {
      const carrier = await carrierFor(carrierId)
      const profile = await repository.get(carrier.code) ?? profiles.get(carrier.code)
      const { code, name, serviceName, currency, basePrice, pricePerKg, volumetricFactor, deliveryDays, maximumWeightKg } = profile
      return { code, name, serviceName, currency, basePrice, pricePerKg, volumetricFactor, deliveryDays, maximumWeightKg }
    },
    async list(carrierId) {
      const carrier = await carrierFor(carrierId)
      const card = await repository.get(carrier.code)
      return { data: card?.configurations ?? [], currencies: rateCurrencies }
    },
    async save(carrierId, input, actor, id) {
      return save(await carrierFor(carrierId), input, actor, id)
    },
    async setStatus(carrierId, id, input, actor) {
      return save(await carrierFor(carrierId), input, actor, id, true)
    },
    async history(carrierId, id, query) {
      requireConfigurationId(id)
      const carrier = await carrierFor(carrierId)
      const { page, pageSize } = parseOrderListQuery(query)
      const data = await repository.history(carrier.code, id, (page - 1) * pageSize, pageSize)
      if (!data) throw unavailable()
      return { data }
    },
    async preview(carrierId, input) {
      await carrierFor(carrierId)
      const configuration = validateCarrierRateConfiguration(input?.configuration)
      const shipment = validateRateShipment(input?.shipment)
      const day = input?.shipDate ?? dayOf(now())
      if (!isValidDate(day)) {
        throw new HttpError(400, 'INVALID_RATE_DATES', 'Choose a valid preview date.')
      }
      return calculateCarrierBaseRate(configuration, shipment, day)
    },
    async configuredCarriers(codes) {
      return new Map((await repository.getForCodes(codes)).map(({ code, configurations }) => [code, configurations]))
    },
    quote(carrier, configurations, shipment) {
      const day = dayOf(now())
      const services = new Map()
      for (const configuration of configurations) {
        const key = normalizeRateText(configuration.serviceName)
        if (!services.has(key)) services.set(key, [])
        services.get(key).push(configuration)
      }
      const rates = []
      const unavailable = []
      for (const configurations of services.values()) {
        const serviceReason = carrierRejection(carrier, shipment, configurations[0].serviceName)
        if (serviceReason) {
          unavailable.push({ carrierCode: carrier.code, serviceName: configurations[0].serviceName, reason: serviceReason })
          continue
        }
        // Rate Calculation Step 01 -> Match the route, shipment type and chargeable weight to an active configuration.
        // Prefer explicitly restricted zones to catch-all zones. Break ties by zone name.
        const candidates = configurations.map((configuration) => ({
          configuration,
          result: calculateCarrierBaseRate(configuration, shipment, day),
          restrictions: ['origins', 'destinations', 'originCountries', 'destinationCountries', 'productCategories']
            .filter((key) => configuration[key]?.length).length,
        })).sort((a, b) => b.restrictions - a.restrictions || a.configuration.zone.localeCompare(b.configuration.zone))
        const eligible = candidates.find(({ result }) => !result.reason)
        if (!eligible) {
          const candidate = candidates.find(({ result }) => !['inactive_service', 'ineffective_configuration'].includes(result.reason)) ?? candidates[0]
          unavailable.push({ carrierCode: carrier.code, serviceName: candidate.configuration.serviceName, reason: candidate.result.reason })
          continue
        }
        const { configuration, result } = eligible
        const { id, revision, serviceName, zone, pricingType } = configuration
        const key = [carrier.code, id, revision, shipment.origin, shipment.destination, shipment.weightKg, shipment.packageCount,
          shipment.dimensions, shipment.productCategory, result.price, shipment.senderCountryCode, shipment.receiverCountryCode]
        rates.push({
          rateId: `RATE-${createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 16)}`,
          carrierCode: carrier.code, carrierName: carrier.name, serviceName, price: result.price, currency: result.currency,
          estimatedDeliveryDays: configuration.deliveryDays,
          pricingBreakdown: { configurationId: id, revision, zone, pricingType, baseRate: result.baseRate ?? result.price,
            surcharge: result.surcharge, customsProcessingFee: result.customsProcessingFee,
            estimatedDutiesAndTaxes: result.estimatedDutiesAndTaxes,
            chargeableWeightKg: result.chargeableWeightKg, volumetricWeightKg: result.volumetricWeightKg,
            total: result.price },
        })
      }
      return { rates, unavailableCarriers: unavailable }
    },
  }
}
