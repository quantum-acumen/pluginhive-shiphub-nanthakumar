import { createHmac, timingSafeEqual } from 'node:crypto'
import { HttpError } from '../errors.js'

export function createCarrierWebhookAuth(secret = process.env.CARRIER_WEBHOOK_SECRET) {
  return (request, _response, next) => {
    if (!secret) {
      next(
        new HttpError(
          503,
          'WEBHOOK_NOT_CONFIGURED',
          'Carrier webhook verification is not configured.',
        ),
      )
      return
    }
    if (!Buffer.isBuffer(request.rawBody)) {
      next(new HttpError(400, 'INVALID_WEBHOOK', 'Webhook request body is invalid.'))
      return
    }
    const supplied = request.get('X-Carrier-Signature') ?? ''
    if (!/^[\da-f]{64}$/i.test(supplied)) {
      next(new HttpError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook signature is invalid.'))
      return
    }
    // Tracking Step 01.1 -> Authenticate the webhook using the signature over its original request bytes.
    const expected = createHmac('sha256', secret).update(request.rawBody).digest()
    const actual = Buffer.from(supplied, 'hex')
    if (!timingSafeEqual(expected, actual)) {
      next(new HttpError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook signature is invalid.'))
      return
    }
    next()
  }
}

export function carrierWebhookAuth(request, response, next) {
  return createCarrierWebhookAuth()(request, response, next)
}
