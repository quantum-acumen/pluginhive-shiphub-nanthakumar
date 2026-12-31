import { listReferencePage } from './referenceFilters.js'
import { HttpError, notFound } from '../errors.js'
import { logger } from '../logger.js'
import { validateId } from '../utils/commons.js'
import { legacyNumericIdPattern, referenceIdPattern } from '../utils/regex.js'
import { validateFields } from '../utils/validations.js'

function validateCarrierAssignments(input, assignedBy) {
  if (!Array.isArray(input) || input.length > 100 ||
      input.some((id) => typeof id !== 'string' || !(referenceIdPattern.test(id) || legacyNumericIdPattern.test(id)))) {
    throw new HttpError(400, 'INVALID_CARRIER_ASSIGNMENT', 'carrierIds must be an array of up to 100 carrier IDs.')
  }
  return { ids: [...new Set(input.map((id) => id.toLowerCase()))], assignedBy }
}

function carrierResponse(carrier) {
  return { ...carrier, hasRateIntegration: carrier.hasRateIntegration ?? false }
}

export function createReferenceService(repository, { quoteCache, trackingOrigin } = {}) {
  const trackingPath = '/api/v1/tracking'
  const trackingEndpoint = trackingOrigin ? new URL(trackingPath, trackingOrigin).href : trackingPath
  const defaultTrackingTemplate = trackingEndpoint + '?trackingNumber={trackingNumber}'
  async function audit(action, id, actor, fields = {}) {
    logger.info('Admin reference change', { action, entityId: id, actor, ...fields })
  }

  function sellerInput(input, actor, partial) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { data: validateFields(input, 'seller', partial) }
    }
    const { carrierIds, ...profile } = input
    if (carrierIds !== undefined && Object.hasOwn(profile, 'carrierId')) {
      throw new HttpError(400, 'INVALID_CARRIER_ASSIGNMENT', 'Use carrierIds for carrier permissions or carrierId for the legacy preferred carrier.')
    }
    const assignment = carrierIds !== undefined ? validateCarrierAssignments(carrierIds, actor) : undefined
    const data = partial && assignment && !Object.keys(profile).length
      ? {} : validateFields(profile, 'seller', partial)
    return { data, assignment }
  }

  return {
    listSellers: () => repository.listSellers(),
    listSellersPage: (query, getAccountStatuses) => listReferencePage(repository.listSellersPage, 'seller', query, getAccountStatuses),
    async listCarriersPage(query) {
      const result = await listReferencePage(repository.listCarriersPage, 'carrier', query)
      return { ...result, data: result.data.map(carrierResponse) }
    },
    ...(typeof repository.getSellersByIds === 'function'
      ? { getSellersByIds: (ids) => repository.getSellersByIds(ids) }
      : {}),
    async getSeller(id) {
      validateId(id)
      const seller = await repository.getSeller(id)
      if (!seller) throw notFound('Seller')
      return seller
    },
    async createSeller(input, actor) {
      const { data, assignment } = sellerInput(input, actor, false)
      const seller = assignment ? await repository.createSeller(data, assignment) : await repository.createSeller(data)
      if (assignment || data.carrierId !== undefined) await quoteCache?.invalidate({ sellerId: seller.id })
      if (actor || assignment) await audit('seller.create', seller.id, actor, { carrierIds: assignment?.ids })
      return seller
    },
    async updateSeller(id, input, actor) {
      validateId(id)
      const { data, assignment } = sellerInput(input, actor, true)
      const seller = assignment ? await repository.updateSeller(id, data, assignment) : await repository.updateSeller(id, data)
      if (!seller) throw notFound('Seller')
      if (assignment || data.carrierId !== undefined) await quoteCache?.invalidate({ sellerId: id })
      if (actor || assignment) await audit('seller.update', id, actor, { carrierIds: assignment?.ids })
      return seller
    },
    async deleteSeller(id) {
      validateId(id)
      if (!(await repository.deleteSeller(id))) throw notFound('Seller')
      await quoteCache?.invalidate({ sellerId: id })
    },
    listCarriers: async () => (await repository.listCarriers()).map(carrierResponse),
    listPermittedCarriers: async (id, options) => {
      if (!id) return []
      const carriers = options?.includeServices
        ? await repository.listPermittedCarriers(id, options)
        : await repository.listPermittedCarriers(id)
      return carriers.map(carrierResponse)
    },
    async getCarrier(id) {
      validateId(id)
      const carrier = await repository.getCarrier(id)
      if (!carrier) throw notFound('Carrier')
      return carrierResponse(carrier)
    },
    async createCarrier(input, actor) {
      const data = validateFields(input, 'carrier')
      const carrier = await repository.createCarrier({
        ...data, trackingUrlTemplate: data.trackingUrlTemplate ?? defaultTrackingTemplate,
      })
      await quoteCache?.invalidate({ carrierId: carrier.id })
      await audit('carrier.create', carrier.id, actor)
      return carrierResponse(carrier)
    },
    async updateCarrier(id, input, actor) {
      validateId(id)
      const changes = validateFields(input, 'carrier', true)
      const carrier = await repository.updateCarrier(id, changes)
      if (!carrier) throw notFound('Carrier')
      await quoteCache?.invalidate({ carrierId: id })
      await audit('carrier.update', id, actor, { fields: Object.keys(changes), isActive: changes.isActive })
      return carrierResponse(carrier)
    },
    async deleteCarrier(id, actor) {
      validateId(id)
      if (!(await repository.deleteCarrier(id))) throw notFound('Carrier')
      await quoteCache?.invalidate({ carrierId: id })
      await audit('carrier.deactivate', id, actor)
    },
  }
}
