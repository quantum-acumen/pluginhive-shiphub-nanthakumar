import { HttpError } from '../errors.js'
import { normalizeCountry, determineShipmentType, normalizeShipmentType, validateDimensions } from '../services/shipmentDetails.js'

import { sellerProductSnapshot } from '../services/productService.js'

export function createAvailabilityHandler({ rateService, referenceService, userService }) {
  return async (req, res) => {
    const { sellerId, senderCountryCode, receiverCountryCode, origin, destination, originPostalCode, destinationPostalCode,
      shipmentType, packageCount = 1, weightKg, dimensions, productId, customs } = req.body ?? {}
    const owner = req.auth.role === 'admin' ? sellerId : req.auth.sellerId
    if (!owner || (req.auth.role !== 'admin' && sellerId !== undefined)) {
      throw new HttpError(403, 'SELLER_REQUIRED', 'Use an authorized seller for this availability check.')
    }
    const [seller, account] = await Promise.all([referenceService.getSeller(owner), userService.getSellerAccount(owner)])
    if (!seller.isActive || !account?.isActive) throw new HttpError(409, 'SELLER_ACCOUNT_INACTIVE', 'The seller account is inactive.')
    const from = normalizeCountry(senderCountryCode, 'Origin country')
    const to = normalizeCountry(receiverCountryCode, 'Destination country')
    if (shipmentType !== undefined) normalizeShipmentType(shipmentType)
    const type = determineShipmentType(from, to)
    if (customs != null) throw new HttpError(400, 'INVALID_SHIPMENT', 'Customs declarations are no longer accepted.')
    if (![origin, destination].every((value) =>
        typeof value === 'string' && value.trim() && value.length <= 120) ||
        ![originPostalCode, destinationPostalCode].every((value) =>
          value === undefined || typeof value === 'string' && /^[\w -]{1,16}$/.test(value)) ||
        (productId !== undefined && (typeof productId !== 'string' || !/^[a-f0-9]{24}$/i.test(productId))) ||
        !Number.isSafeInteger(packageCount) || packageCount < 1 || packageCount > 1000 ||
        !Number.isFinite(weightKg) || weightKg < 0.01 || weightKg > 500) {
      throw new HttpError(400, 'INVALID_SHIPMENT', 'Check the route, shipment type, weight, and package count.')
    }
    const { productCategory } = await sellerProductSnapshot(productId, owner)
    const result = await rateService.availability({
      origin: origin.trim(), destination: destination.trim(), senderCountryCode: from, receiverCountryCode: to,
      originPostalCode, destinationPostalCode, shipmentType: type, packageCount, weightKg, dimensions: validateDimensions(dimensions),
      ...(productCategory ? { productCategory } : {}),
    }, owner)
    res.set('Cache-Control', 'private, no-store').json(result)
  }
}
