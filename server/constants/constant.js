
export const transitions = {
  LabelCreated: ['Manifested', 'PickedUp', 'InTransit', 'Cancelled'],
  Manifested: ['PickedUp', 'Cancelled'],
  PickedUp: ['InTransit', 'Exception', 'Cancelled'],
  InTransit: ['OutForDelivery', 'Delivered', 'Exception', 'Cancelled'],
  OutForDelivery: ['Delivered', 'Exception'],
  Exception: ['InTransit', 'Cancelled'],
  Delivered: [],
  Cancelled: [],
}

export const eventStatuses = {
  MANIFESTED: 'Manifested',
  DELIVERY_FAILED: 'Exception',
  RETURNED: 'Exception',
  PICKED_UP: 'PickedUp',
  IN_TRANSIT: 'InTransit',
  OUT_FOR_DELIVERY: 'OutForDelivery',
  DELIVERED: 'Delivered',
  EXCEPTION: 'Exception',
  CANCELLED: 'Cancelled',
}
export const manualEventTypes = {
  PickedUp: 'PICKED_UP',
  InTransit: 'IN_TRANSIT',
  OutForDelivery: 'OUT_FOR_DELIVERY',
  Delivered: 'DELIVERED',
}
