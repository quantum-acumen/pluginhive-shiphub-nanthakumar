import { asyncHandler } from './asyncHandler.js'

export function createShippingController(rateService, shipmentService) {
  return {
    getRates: asyncHandler(async (request, response) => {
      const result = await rateService.getRates(
        request.params.id,
        request.body?.dimensions,
        request.auth.sellerId,
      )
      response.json({
        data: Array.isArray(result) ? result : result.rates,
        ...(!Array.isArray(result) ? { unavailableCarriers: result.unavailableCarriers } : {}),
      })
    }),
    selectRate: asyncHandler(async (request, response) => {
      response.json(
        await rateService.selectRate(
          request.params.id,
          request.body,
          request.auth.sellerId,
        ),
      )
    }),
    getShipment: asyncHandler(async (request, response) => {
      response.json(
        await shipmentService.getShipment(
          request.params.id,
          request.auth.sellerId,
        ),
      )
    }),
    createLabel: asyncHandler(async (request, response) => {
      const result = await shipmentService.createLabel(
        request.params.id,
        request.auth.sellerId,
      )
      response.status(result.replayed ? 200 : 201).json(result.shipment)
    }),
    createManifest: asyncHandler(async (request, response) => {
      const result = await shipmentService.createManifest(
        request.params.id,
        request.auth.sellerId,
      )
      response.status(result.replayed ? 200 : 201).json(result.shipment)
    }),
    markShipmentStatus: asyncHandler(async (request, response) => {
      response.json(
        await shipmentService.markStatus(
          request.params.id,
          request.body,
          request.auth.sellerId,
        ),
      )
    }),
  }
}
