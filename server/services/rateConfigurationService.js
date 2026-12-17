import { createHash } from 'node:crypto'
import { carrierProfiles } from '../../carrier-mock/rateCards.js'
import { HttpError } from '../errors.js'
import { logger } from '../logger.js'
import { validateId } from '../utils/commons.js'
import { referenceIdPattern } from '../utils/regex.js'
import { parseOrderListQuery } from '../utils/validations.js'

const markupTypes = ['fixed', 'percentage']
const fields = ['sellerId', 'service', 'currency', 'markupType', 'markup', 'shippingCharge', 'surcharge', 'isActive', 'revision']

function validateInput(input, id) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some((field) => !fields.includes(field))) {
    throw new HttpError(400, 'INVALID_CONFIGURATION', 'Provide valid rate configuration fields.')
  }

  const { sellerId, currency, markupType, markup, shippingCharge, surcharge, isActive, revision } = input
  const service = typeof input.service === 'string' ? input.service.trim() : ''
  const validAmount = (amount, max) => typeof amount === 'number' && Number.isFinite(amount) &&
    amount >= 0 && amount <= max && Number(amount.toFixed(2)) === amount
  if (sellerId !== null) validateId(sellerId)
  if (!service || service.length > 120 || Array.from(service).some((character) => character.charCodeAt(0) < 32) ||
      typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) ||
      !markupTypes.includes(markupType) || !validAmount(markup, markupType === 'percentage' ? 1000 : 1000000) ||
      !validAmount(shippingCharge, 1000000) || !validAmount(surcharge, 1000000) ||
      typeof isActive !== 'boolean' || (id && (!Number.isSafeInteger(revision) || revision < 1))) {
    throw new HttpError(400, 'INVALID_CONFIGURATION', 'Enter a service, a three-letter currency, and valid charges with up to two decimal places.')
  }
  return { sellerId, service, currency, markupType, markup, shippingCharge, surcharge, isActive, revision }
}

export function createRateConfigurationService({ repository, referenceService, invalidateRates }) {
  async function integratedCarrier(carrierId) {
    const carrier = await referenceService.getCarrier(carrierId)
    if (!carrier.hasRateIntegration) {
      throw new HttpError(409, 'NO_RATE_INTEGRATION', 'This carrier has no rate integration.')
    }
    return carrier
  }

  return {
    async getRateCard(carrierId) {
      const carrier = await integratedCarrier(carrierId)
      return carrierProfiles.find(({ code }) => code === carrier.code)
    },
    async list(carrierId, query) {
      const carrier = await integratedCarrier(carrierId)
      const { page, pageSize } = parseOrderListQuery(query)
      const { sellerId = null, service = null, status, markupType = null, sort = 'service' } = query
      if (sellerId !== null && sellerId !== 'default') validateId(sellerId)
      if ((service !== null && (typeof service !== 'string' || service.length > 120)) ||
          (status !== undefined && !['active', 'inactive'].includes(status)) ||
          (markupType !== null && !markupTypes.includes(markupType)) || !['service', 'newest', 'oldest'].includes(sort)) {
        throw new HttpError(400, 'INVALID_FILTER', 'Select valid rate configuration filters.')
      }
      return repository.list(carrier.id, { page, pageSize, sellerId, service: service?.trim() ?? null,
        status: status === undefined ? null : status === 'active', markupType, sort })
    },
    async history(carrierId, id, query) {
      const carrier = await integratedCarrier(carrierId)
      if (!referenceIdPattern.test(id)) throw new HttpError(400, 'INVALID_ID', 'Invalid rate configuration ID.')
      const { page, pageSize } = parseOrderListQuery(query)
      return repository.history(carrier.id, id, page, pageSize)
    },
    async save(carrierId, input, actor, id) {
      if (id && !referenceIdPattern.test(id)) throw new HttpError(400, 'INVALID_ID', 'Invalid rate configuration ID.')
      // Rate Configuration Step 03 -> Validate the rule and confirm that the carrier supports rate comparison.
      const rule = validateInput(input, id)
      const carrier = await integratedCarrier(carrierId)
      const saved = await repository.save(carrier, rule, actor, id)
      try {
        // Rate Configuration Step 05 -> Invalidate Redis after commit. Cached quotes contain carrier prices only.
        await invalidateRates()
      } catch (error) {
        logger.warn('Rate cache invalidation failed', { configurationId: saved.id, code: error.code ?? error.name })
      }
      return saved
    },
    applicable: repository.applicable,
  }
}

export function applyRateConfiguration(rate, configurations) {
  const rule = configurations.find((item) => item.carrierCode === rate.carrierCode &&
    item.serviceKey === rate.serviceName.trim().toLowerCase() && item.currency === rate.currency)
  if (!rule) return rate
  const base = Math.round(rate.price * 100)
  const markup = rule.markupType === 'percentage'
    ? Math.round(base * Math.round(rule.markup * 100) / 10000)
    : Math.round(rule.markup * 100)
  const price = (base + markup + Math.round(rule.shippingCharge * 100) + Math.round(rule.surcharge * 100)) / 100
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([rate.rateId, rule.id, rule.revision, price])).digest('hex').slice(0, 16)
  return { ...rate, price, rateId: `RATE-${fingerprint}` }
}
