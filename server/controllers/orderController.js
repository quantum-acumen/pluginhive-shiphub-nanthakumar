import { asyncHandler } from './asyncHandler.js'
import { HttpError } from '../errors.js'
import { logger } from '../logger.js'
import { validateOrderStatusInput } from '../utils/validations.js'

function requireAdmin(request) {
  if (request.auth.role !== 'admin') {
    throw new HttpError(403, 'FORBIDDEN', 'Admin access is required.')
  }
}

export function createOrderController(service, referenceService, userService, searchIndex, quoteCache) {
  return {
    list: asyncHandler(async (request, response) => {
      response.json(
        await service.listOrders(
          request.query,
          undefined,
          request.auth.sellerId,
          { searchIndex },
        ),
      )
    }),
    get: asyncHandler(async (request, response) => {
      response.json(
        await service.getOrder(
          request.params.id,
          undefined,
          request.auth.sellerId,
        ),
      )
    }),
    updateStatus: asyncHandler(async (request, response) => {
      if (request.body?.status === 'Cancelled') {
        requireAdmin(request)
        validateOrderStatusInput(request.body)
        return response.json(await service.cancelOrder(request.params.id, request.auth))
      }
      response.json(
        await service.updateOrderStatus(
          request.params.id,
          request.body,
          undefined,
          request.auth.sellerId,
        ),
      )
    }),
    // Order Step 07B -> POST /api/v1/orders authorizes the seller or validates the Admin's assigned seller here.
    create: asyncHandler(async (request, response) => {
      const { sellerId, ...input } = request.body ?? {}
      let orderSellerId
      if (request.auth.role === 'admin') {
        if (typeof sellerId !== 'string' || !sellerId.trim()) {
          throw new HttpError(
            400,
            'SELLER_ASSIGNMENT_REQUIRED',
            'Assign the order to a seller before creating it.',
          )
        }
        orderSellerId = sellerId
        const seller = await referenceService.getSeller(orderSellerId)
        if (typeof userService?.getSellerAccount === 'function') {
          const account = await userService.getSellerAccount(orderSellerId)
          if (!(account?.isActive ?? seller.isActive)) {
            throw new HttpError(
              409,
              'SELLER_ACCOUNT_INACTIVE',
              'Orders can only be assigned to an active seller account.',
            )
          }
        }
      } else {
        if (Object.hasOwn(request.body ?? {}, 'sellerId')) {
          throw new HttpError(
            403,
            'FORBIDDEN',
            'Sellers can only create orders assigned to their own account.',
          )
        }
        orderSellerId = request.auth.sellerId
        if (!orderSellerId) {
          throw new HttpError(
            401,
            'UNAUTHORIZED',
            'A valid seller bearer token is required.',
          )
        }
      }
      const result = await service.createOrder(
        input,
        // Order Step 08B -> Pass the optional REST header to the same service used by the GraphQL mutation.
        request.get('Idempotency-Key'),
        undefined,
        orderSellerId,
      )
      if (request.auth.role === 'admin' && !result.replayed) {
        logger.info('Admin created order', { actor: request.auth.userId, orderId: result.order.id, sellerId: orderSellerId })
      }
      response
        // Order Step 16A.REST -> Return 201 for a new order or 200 for a replay, with the replay flag in the header.
        .status(result.replayed ? 200 : 201)
        .set('Idempotency-Replayed', String(result.replayed))
        .json(result.order)
    }),
    update: asyncHandler(async (request, response) => {
      response.json(await service.updateOrder(
        request.params.id, request.body, undefined, request.auth.sellerId,
      ))
    }),
    assign: asyncHandler(async (request, response) => {
      requireAdmin(request)
      const { sellerId, productId } = request.body ?? {}
      const seller = await referenceService.getSeller(sellerId)
      if (typeof userService?.getSellerAccount === 'function') {
        const account = await userService.getSellerAccount(sellerId)
        if (!(account?.isActive ?? seller.isActive)) {
          throw new HttpError(
            409,
            'SELLER_ACCOUNT_INACTIVE',
            'Orders can only be assigned to an active seller account.',
          )
        }
      }
      const order = await service.assignOrder(request.params.id, sellerId, ...(productId === undefined ? [] : [undefined, productId]))
      await quoteCache?.invalidate({ orderId: request.params.id })
      logger.info('Admin reassigned order', { actor: request.auth.userId, orderId: request.params.id, sellerId })
      response.json(order)
    }),
    remove: asyncHandler(async (request, response) => {
      requireAdmin(request)
      await service.deleteOrder(request.params.id)
      await quoteCache?.invalidate({ orderId: request.params.id })
      logger.info('Admin deleted order', { actor: request.auth.userId, orderId: request.params.id })
      response.status(204).end()
    }),
    searchOrders: asyncHandler(async (request, response) => {
      const result = await service.searchOrders(request.query, request.auth, { searchIndex })
      response.set('Cache-Control', 'private, no-store').json(result)
    }),
  }
}
