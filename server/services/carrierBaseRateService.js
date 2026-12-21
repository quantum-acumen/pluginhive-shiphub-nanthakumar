import { createHash, randomUUID } from 'node:crypto'
import { HttpError, notFound } from '../errors.js'
import { isValidDate } from '../utils/commons.js'
import { legacyNumericIdPattern, referenceIdPattern } from '../utils/regex.js'
import { parseOrderListQuery } from '../utils/validations.js'
import { calculateCarrierBaseRate, normalizeRateText, validateCarrierRateConfiguration, validateRateShipment } from './carrierRatePricing.js'
import { carrierRejection } from './carrierCapabilities.js'
import { rateCurrencies } from './rateMoney.js'

const dayOf = (date) => date.toISOString().slice(0, 10)
const legacyFields = ['legacyVolumetricFactor', 'legacySameLocationMultiplier', 'legacySameInitialMultiplier', 'legacyOtherRouteMultiplier']
const unavailable = () => notFound('Carrier rate configuration')
const changed = () => new HttpError(409, 'CARRIER_RATE_CHANGED', 'This rate configuration changed. Reload and try again.')

function requireConfigurationId(id) {
  if (!referenceIdPattern.test(id)) throw unavailable()
}

function overlaps(left, right) {
  return (left.shipmentType ?? 'DOMESTIC') === (right.shipmentType ?? 'DOMESTIC') &&
    left.isActive && right.isActive && left.serviceId === right.serviceId &&
    normalizeRateText(left.zone) === normalizeRateText(right.zone) &&
    (!left.effectiveEnd || right.effectiveStart <= left.effectiveEnd) &&
    (!right.effectiveEnd || left.effectiveStart <= right.effectiveEnd)
}

export function createCarrierBaseRateService({ repository, referenceService, now = () => new Date(), quoteCache }) {
  const carrierFor = (id) => referenceService.getCarrier(id)

  function publicRate(rate) {
    const result = { ...rate }
    for (const key of ['serviceActive', ...legacyFields]) delete result[key]
    return { ...result, roundingIncrementKg: result.roundingIncrementKg ?? 0.001 }
  }

  async function save(carrier, input, actor, id, statusOnly = false) {
    if (id) {
      requireConfigurationId(id)
      if (!Number.isSafeInteger(input?.revision) || input.revision < 1) throw changed()
    }
    if (statusOnly && typeof input?.isActive !== 'boolean') {
      throw new HttpError(400, 'INVALID_CARRIER_RATE_CONFIGURATION', 'Select a rate configuration status.')
    }
    const saved = await repository.withCarrier(carrier, async (catalog) => {
      const configurations = await catalog.listRates()
      const previous = id ? configurations.find((rate) => rate.id === id) : null
      if (id && !previous) throw unavailable()
      if (previous && previous.revision !== input.revision) throw changed()
      let changes = { isActive: input?.isActive }
      if (!statusOnly) {
        const { serviceId, ...fields } = input ?? {}
        const services = await catalog.listServices()
        const service = services.find((entry) => serviceId ? entry.id === serviceId :
          normalizeRateText(entry.name) === normalizeRateText(fields.serviceName))
        if (!service) throw new HttpError(400, 'INVALID_CARRIER_SERVICE', 'Select an existing service for this carrier.')
        changes = { ...validateCarrierRateConfiguration({ ...fields, serviceName: service.name }), serviceId: service.id }
      }
      const timestamp = now()
      const rate = {
        ...previous, ...changes,
        shipmentType: changes.shipmentType ?? (statusOnly ? previous.shipmentType : 'DOMESTIC'),
        id: previous?.id ?? randomUUID(), revision: (previous?.revision ?? 0) + 1,
        createdAt: previous?.createdAt ?? timestamp, createdBy: previous?.createdBy ?? actor,
        updatedAt: timestamp, updatedBy: actor,
      }
      if (previous?.legacyVolumetricFactor != null) {
        if (rate.pricingType === 'linear' && rate.shipmentType === 'DOMESTIC') rate.roundingIncrementKg = null
        else for (const key of legacyFields) {
          delete rate[key]
        }
      }
      if (!statusOnly) {
        for (const key of ['basePrice', 'pricePerKg', 'surcharge', 'customsProcessingFee', 'estimatedDutiesAndTaxes']) {
          rate[key] = changes[key] ?? null
        }
      }
      if (configurations.some((existing) => existing.id !== rate.id && overlaps(existing, rate))) {
        throw new HttpError(409, 'DUPLICATE_CARRIER_RATE', 'Active rates for this service and zone overlap.')
      }
      const after = publicRate(rate)
      await catalog.saveRate(rate, { revision: rate.revision, actor, changedAt: timestamp, after })
      return { after, previousServiceId: previous?.serviceId }
    })
    if (!saved) throw unavailable()
    const { after, previousServiceId } = saved
    const serviceIds = new Set([after.serviceId, previousServiceId].filter(Boolean))
    await Promise.all([...serviceIds].map((serviceId) => quoteCache?.invalidate({ carrierId: carrier.id, serviceId })))
    return after
  }

  return {
    async listServices(carrierId) {
      return repository.listServices((await carrierFor(carrierId)).id)
    },
    async saveService(carrierId, input, id) {
      const invalid = () => new HttpError(400, 'INVALID_CARRIER_SERVICE', 'Enter a valid service name, code, and status.')
      if (id && !referenceIdPattern.test(id) && !legacyNumericIdPattern.test(id)) throw notFound('Carrier service')
      if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length ||
          Object.keys(input).some((key) => !['code', 'name', 'isActive'].includes(key))) throw invalid()
      const carrier = await carrierFor(carrierId)
      try {
        const service = await repository.withCarrier(carrier, async (catalog) => {
          const services = await catalog.listServices()
          const previous = id ? services.find((item) => item.id === id) : null
          if (id && !previous) throw notFound('Carrier service')
          const { code, name, isActive = true } = { ...previous, ...input }
          const codeChanged = !previous || code !== previous.code
          if ((codeChanged &&
               (typeof code !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,119}$/.test(code))) ||
              typeof name !== 'string' || !name.trim() || name.trim().length > 120 ||
              [...name].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) || typeof isActive !== 'boolean') throw invalid()
          if (codeChanged && services.some((item) => item.id !== id && normalizeRateText(item.code) === normalizeRateText(code))) {
            throw new HttpError(409, 'DUPLICATE_CARRIER_SERVICE', 'A service with this name or code already exists.')
          }
          return catalog.saveService({ id, code, name: name.trim(), isActive }, Boolean(id))
        })
        if (!service) throw notFound('Carrier service')
        await quoteCache?.invalidate({ carrierId: carrier.id, serviceId: service.id })
        return service
      } catch (error) {
        if (error.code === '23505') throw new HttpError(409, 'DUPLICATE_CARRIER_SERVICE', 'A service with this name or code already exists.')
        throw error
      }
    },
    async defaultCard(carrierId) {
      const carrier = await carrierFor(carrierId)
      const rates = (await repository.getForCodes([carrier.code])).get(carrier.code)
      const rate = rates.find((item) => item.legacyVolumetricFactor != null) ?? rates[0]
      return { code: carrier.code, name: carrier.name, serviceName: rate?.serviceName ?? null,
        currency: rate?.currency ?? null, basePrice: rate?.basePrice ?? null, pricePerKg: rate?.pricePerKg ?? null,
        volumetricFactor: rate?.legacyVolumetricFactor ?? null,
        deliveryDays: rate?.deliveryDays ?? null, maximumWeightKg: rate?.maximumWeightKg ?? null }
    },
    async list(carrierId) {
      const carrier = await carrierFor(carrierId)
      const rates = (await repository.getForCodes([carrier.code])).get(carrier.code)
      return { data: rates.map(publicRate), currencies: rateCurrencies }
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
      const data = await repository.history(carrier.id, id, (page - 1) * pageSize, pageSize)
      if (!data) throw unavailable()
      return { data }
    },
    async preview(carrierId, input) {
      await carrierFor(carrierId)
      const { serviceId, ...fields } = input?.configuration ?? {}
      if (serviceId) {
        const services = await repository.listServices(carrierId)
        const service = services.find(({ id }) => id === serviceId)
        if (!service) throw new HttpError(400, 'INVALID_CARRIER_SERVICE', 'Select an existing service for this carrier.')
        fields.serviceName = service.name
      }
      const configuration = validateCarrierRateConfiguration(fields)
      const shipment = validateRateShipment(input?.shipment)
      const day = input?.shipDate ?? dayOf(now())
      if (!isValidDate(day)) {
        throw new HttpError(400, 'INVALID_RATE_DATES', 'Choose a valid preview date.')
      }
      return calculateCarrierBaseRate(configuration, shipment, day)
    },
    configuredCarriers: (codes) => repository.getForCodes(codes),
    quoteDay: () => dayOf(now()),
    quote(carrier, configurations, shipment, { day = dayOf(now()), cachedQuotes } = {}) {
      const services = new Map()
      for (const configuration of configurations) {
        const key = configuration.serviceId ?? normalizeRateText(configuration.serviceName)
        if (!services.has(key)) services.set(key, [])
        services.get(key).push(configuration)
      }
      const rates = []
      const unavailable = []
      for (const configurations of services.values()) {
        const serviceReason = configurations[0].serviceActive === false ? 'inactive_service' :
          carrierRejection(carrier, shipment, configurations[0].serviceName)
        if (serviceReason) {
          unavailable.push({ carrierCode: carrier.code, serviceName: configurations[0].serviceName, reason: serviceReason })
          continue
        }
        // Rate Calculation Step 01 -> Match the route, shipment type and chargeable weight to an active configuration.
        // Prefer explicitly restricted zones to catch-all zones. Break ties by zone name.
        const candidates = configurations.map((configuration) => {
          const cached = cachedQuotes?.get(configuration.id)
          return {
            configuration, cached,
            result: cached ?? calculateCarrierBaseRate(configuration, shipment, day),
            restrictions: ['origins', 'destinations', 'originCountries', 'destinationCountries', 'productCategories']
              .filter((key) => configuration[key]?.length).length,
          }
        }).sort((a, b) => b.restrictions - a.restrictions ||
          Number(a.configuration.legacyVolumetricFactor != null) - Number(b.configuration.legacyVolumetricFactor != null) ||
          a.configuration.zone.localeCompare(b.configuration.zone))
        const eligible = candidates.find(({ result }) => !result.reason)
        if (!eligible) {
          const candidate = candidates.find(({ result }) => !['inactive_service', 'ineffective_configuration'].includes(result.reason)) ?? candidates[0]
          unavailable.push({ carrierCode: carrier.code, serviceName: candidate.configuration.serviceName, reason: candidate.result.reason })
          continue
        }
        if (eligible.cached) {
          rates.push(eligible.cached)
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
