export function createCarrierEventProcessor({ applyCarrierEvent, projectShipmentUpdate, publishShipmentUpdate }) {
  return async (event, carrierCode) => {
    const result = await applyCarrierEvent(event, carrierCode)
    const shipment = result.shipment
    if (shipment && !result.historical) {
      const { sellerId, orderId, status } = shipment
      await projectShipmentUpdate?.(orderId)
      await publishShipmentUpdate({
        sellerId, orderId, shipmentStatus: status, eventId: event.eventId, occurredAt: event.occurredAt,
        orderStatus: status === 'Delivered' || status === 'Cancelled' ? status : 'In Transit',
      })
    }
    return result
  }
}
