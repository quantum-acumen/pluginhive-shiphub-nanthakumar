import { asyncHandler } from './asyncHandler.js'

export function createOrderController(service) {
  return {
    list: asyncHandler(async (request, response) => {
      response.json(await service.listOrders(request.query))
    }),
    get: asyncHandler(async (request, response) => {
      response.json(await service.getOrder(request.params.id))
    }),
    updateStatus: asyncHandler(async (request, response) => {
      response.json(
        await service.updateOrderStatus(request.params.id, request.body),
      )
    }),
    create: asyncHandler(async (request, response) => {
      const result = await service.createOrder(
        request.body,
        request.get('Idempotency-Key'),
      )
      response
        .status(result.replayed ? 200 : 201)
        .set('Idempotency-Replayed', String(result.replayed))
        .json(result.order)
    }),
  }
}
