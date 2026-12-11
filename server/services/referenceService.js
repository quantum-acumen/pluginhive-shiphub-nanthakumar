import { notFound } from '../errors.js'
import { validateId } from '../utils/commons.js'
import { validateFields } from '../utils/validations.js'



export function createReferenceService(repository, { invalidateRates = async () => {} } = {}) {
  return {
    listSellers: () => repository.listSellers(),
    ...(typeof repository.getSellersByIds === 'function'
      ? { getSellersByIds: (ids) => repository.getSellersByIds(ids) }
      : {}),
    async getSeller(id) {
      validateId(id)
      const seller = await repository.getSeller(id)
      if (!seller) throw notFound('Seller')
      return seller
    },
    async createSeller(input) {
      return repository.createSeller(validateFields(input, 'seller'))
    },
    async updateSeller(id, input) {
      validateId(id)
      const changes = validateFields(input, 'seller', true)
      const seller = await repository.updateSeller(id, changes)
      if (!seller) throw notFound('Seller')
      return seller
    },
    async deleteSeller(id) {
      validateId(id)
      if (!(await repository.deleteSeller(id))) throw notFound('Seller')
    },
    listCarriers: () => repository.listCarriers(),
    async getCarrier(id) {
      validateId(id)
      const carrier = await repository.getCarrier(id)
      if (!carrier) throw notFound('Carrier')
      return carrier
    },
    async createCarrier(input) {
      const carrier = await repository.createCarrier(validateFields(input, 'carrier'))
      try { await invalidateRates() } catch { /* Cache expiry bounds stale rate data when Redis is down. */ }
      return carrier
    },
    async updateCarrier(id, input) {
      validateId(id)
      const changes = validateFields(input, 'carrier', true)
      const carrier = await repository.updateCarrier(id, changes)
      if (!carrier) throw notFound('Carrier')
      try { await invalidateRates() } catch { /* Cache expiry bounds stale rate data when Redis is down. */ }
      return carrier
    },
    async deleteCarrier(id) {
      validateId(id)
      if (!(await repository.deleteCarrier(id))) throw notFound('Carrier')
      try { await invalidateRates() } catch { /* Cache expiry bounds stale rate data when Redis is down. */ }
    },
  }
}
