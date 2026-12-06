import { asyncHandler } from './asyncHandler.js'

export function createOrderController(service) {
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
      const result = await service.createOrder(
        request.body,
        request.get('Idempotency-Key'),
        undefined,
        request.auth.sellerId,
      )
      response
        .status(result.replayed ? 200 : 201)
        .set('Idempotency-Replayed', String(result.replayed))
        .json(result.order)
    }),
  }
}
