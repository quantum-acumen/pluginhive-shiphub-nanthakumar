import { asyncHandler } from './asyncHandler.js'
import { HttpError } from '../errors.js'

function requireAdmin(request) {
  if (request.auth.role !== 'admin') {
    throw new HttpError(403, 'FORBIDDEN', 'Admin access is required.')
  }
}

export function createOrderController(service, referenceService, userService) {
  return {
    list: asyncHandler(async (request, response) => {
      response.json(
        await service.listOrders(
          request.query,
          undefined,
          request.auth.sellerId,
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
      response.json(
        await service.updateOrderStatus(
          request.params.id,
          request.body,
          undefined,
          request.auth.sellerId,
        ),
      )
    }),
    create: asyncHandler(async (request, response) => {
      requireAdmin(request)
      console.log("Order payload:", request.body);

      const { sellerId, ...input } = request.body ?? {}
      console.log("Seller ID:", typeof sellerId);
      // if (typeof sellerId !== 'string') {
      //   throw new HttpError(
      //     400,
      //     'SELLER_ASSIGNMENT_REQUIRED',
      //     'Assign the order to a seller before creating it.',
      //   )
      // }
      await referenceService.getSeller(sellerId);
      console.log("Seller ID after validation:", sellerId);
      if (typeof userService?.getSellerAccount === 'function') {
        const account = await userService.getSellerAccount(sellerId)
        if (!account?.isActive) {
          throw new HttpError(
            409,
            'SELLER_ACCOUNT_INACTIVE',
            'Orders can only be assigned to an active seller account.',
          )
        }
      }
      console.log("Creating order with input:", input, "idempotencyKey:", request.get('Idempotency-Key'), "sellerId:", sellerId);
      const result = await service.createOrder(
        input,
        request.get('Idempotency-Key'),
        undefined,
        sellerId,
      )
      response
        .status(result.replayed ? 200 : 201)
        .set('Idempotency-Replayed', String(result.replayed))
        .json(result.order)
    }),
    update: asyncHandler(async (request, response) => {
      requireAdmin(request)
      response.json(await service.updateOrder(request.params.id, request.body))
    }),
    assign: asyncHandler(async (request, response) => {
      requireAdmin(request)
      const { sellerId } = request.body ?? {}
      await referenceService.getSeller(sellerId)
      if (typeof userService?.getSellerAccount === 'function') {
        const account = await userService.getSellerAccount(sellerId)
        if (!account?.isActive) {
          throw new HttpError(
            409,
            'SELLER_ACCOUNT_INACTIVE',
            'Orders can only be assigned to an active seller account.',
          )
        }
      }
      response.json(await service.assignOrder(request.params.id, sellerId))
    }),
    remove: asyncHandler(async (request, response) => {
      requireAdmin(request)
      await service.deleteOrder(request.params.id)
      response.status(204).end()
    }),
  }
}
