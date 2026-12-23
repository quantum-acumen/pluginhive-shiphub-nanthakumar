import defaults from '../../db/migrations/legacy-carrier-rate-cards.json' with { type: 'json' }
import { legacyRateConfiguration } from '../../db/migrations/carrierRateCatalog.js'
import { createCarrierBaseRateService } from '../../services/carrierBaseRateService.js'
import { validateRateShipment } from '../../services/carrierRatePricing.js'
import { sortRates } from '../../services/rateMoney.js'

export const carrierCodes = defaults.map(({ code }) => code)

export function fixtureCatalog(referenceService, profiles = defaults) {
  const records = new Map(profiles.map((profile, index) => [profile.code, [{
    ...legacyRateConfiguration(profile, `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`),
    serviceName: profile.serviceName,
  }]]))
  const repository = { getForCodes: async (codes) => new Map(codes.map((code) => [code, records.get(code) ?? []])) }
  return { ...createCarrierBaseRateService({ repository, referenceService }), records }
}

export function calculateRates(shipment) {
  const catalog = fixtureCatalog()
  const valid = { ...validateRateShipment(shipment), shipmentType: shipment.shipmentType }
  return defaults.flatMap(({ code, name }) => catalog.quote({ code, name }, catalog.records.get(code), valid).rates).sort(sortRates)
}
