import { Router } from 'express'
import { asyncHandler } from '../controllers/asyncHandler.js'
import { HttpError } from '../errors.js'
import { addSellerProduct, listSellerProducts } from '../services/productService.js'

export function createProductsRouter(authenticate, referenceService) {
  const router = Router()
  router.use(authenticate, asyncHandler(async (request, response, next) => {
    const requested = request.query.sellerId
    const sellerId = request.auth.role === 'admin' ? requested : request.auth.sellerId
    if (typeof sellerId !== 'string' || !sellerId) {
      throw new HttpError(400, 'SELLER_ASSIGNMENT_REQUIRED', 'Select a seller to access their product catalog.')
    }
    if (request.auth.role === 'seller' && requested !== undefined && requested !== sellerId) {
      throw new HttpError(403, 'PRODUCT_NOT_PERMITTED', 'Sellers can only access their own product catalog.')
    }
    if (request.auth.role === 'admin') await referenceService.getSeller(sellerId)
    response.locals.catalogSellerId = sellerId
    response.set('Cache-Control', 'private, no-store')
    next()
  }))
  router.get('/', asyncHandler(async (_request, response) => {
    response.json({ data: await listSellerProducts(response.locals.catalogSellerId) })
  }))
  router.post('/', asyncHandler(async (request, response) => {
    response.status(201).json(await addSellerProduct(response.locals.catalogSellerId, request.body))
  }))
  return router
}
