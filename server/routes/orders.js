import { createBulkJobRouter } from './bulkJobs.js'
import { Router } from 'express'
import { createOrderController } from '../controllers/orderController.js'
import { createShippingController } from '../controllers/shippingController.js'

export function createOrdersRouter({
  orderService,
  rateService,
  shipmentService,
  referenceService,
  userService,
  authenticate,
  trackingClient,
  searchIndex,
  quoteCache,
  bulkJobs,
}) {
  const router = Router()
  const controller = createOrderController(
    orderService,
    referenceService,
    userService,
    searchIndex,
    quoteCache,
  )
  const shippingController = createShippingController(rateService, shipmentService, trackingClient)
  // Order Step 05B -> Authenticate the alternative REST create route and all order and fulfilment routes below.
  router.use(authenticate)
  if (bulkJobs) {
    router.use('/bulk', createBulkJobRouter(bulkJobs, 'import'))
    router.use('/labels/bulk', createBulkJobRouter(bulkJobs, 'labels'))
  }
  router.get('/', controller.list)
  router.post('/', controller.create)
  router.patch('/:id/status', controller.updateStatus)
  router.put('/:id', controller.update)
  router.patch('/:id/seller', controller.assign)
  router.delete('/:id', controller.remove)
  router.post('/:id/rates', shippingController.getRates)
  router.post('/:id/rate', shippingController.selectRate)
  router.get('/:id/shipment', shippingController.getShipment)
  router.get('/:id/shipment/documents/:type', shippingController.getDocumentUrl)
  router.post('/:id/shipments/labels', shippingController.createLabel)
  router.post('/:id/shipments/manifest', shippingController.createManifest)
  router.patch('/:id/shipment/status', shippingController.markShipmentStatus)
  router.get('/search/orders', controller.searchOrders)
  router.get('/:id', controller.get)
  return router
}
