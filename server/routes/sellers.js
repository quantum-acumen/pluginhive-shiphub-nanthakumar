import { Router } from 'express'
import { asyncHandler } from '../controllers/asyncHandler.js'
import { createAdminAuth } from '../middleware/adminAuth.js'

const sellerUuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const legacyNumericSellerIdPattern = /^[1-9]\d*$/

export function createSellersRouter(
  referenceService,
  authenticate,
  { userService, authService } = {},
) {
  const router = Router()
  router.use(authenticate ?? createAdminAuth(authService))

  router.get(
    '/',
    asyncHandler(async (_request, response) => {
      const sellers = await referenceService.listSellers()
      const data = await Promise.all(
        sellers.map(async (seller) => {
          // Preserve account lookup for UUID and legacy numeric seller IDs.
          const account =
            (sellerUuidPattern.test(String(seller.id)) ||
              legacyNumericSellerIdPattern.test(String(seller.id)))
              ? await userService?.getSellerAccount?.(String(seller.id))
              : null
          return { ...seller, isActive: account?.isActive ?? seller.isActive ?? null }
        }),
      )
      response.json({ data })
    }),
  )

  router.post(
    '/',
    asyncHandler(async (request, response) => {
      if (typeof request.body?.password === 'string' && authService) {
        const { user } = await authService.registerSeller(request.body)
        const seller = await referenceService.getSeller(user.sellerId)
        response.status(201).json({ ...seller, isActive: true })
        return
      }
      response.status(201).json(await referenceService.createSeller(request.body))
    }),
  )

  router.get(
    '/:id',
    asyncHandler(async (request, response) => {
      const seller = await referenceService.getSeller(request.params.id)
      const account = await userService?.getSellerAccount?.(seller.id)
      response.json({ ...seller, isActive: account?.isActive ?? seller.isActive ?? null })
    }),
  )

  router.patch(
    '/:id',
    asyncHandler(async (request, response) => {
      const { isActive, password, ...sellerChanges } = request.body ?? {}
      let seller
      if (Object.keys(sellerChanges).length) {
        seller = await referenceService.updateSeller(request.params.id, sellerChanges)
      } else {
        seller = await referenceService.getSeller(request.params.id)
      }

      const accountChanges = {
        ...(Object.hasOwn(sellerChanges, 'name')
          ? { name: sellerChanges.name }
          : {}),
        ...(Object.hasOwn(sellerChanges, 'email')
          ? { email: sellerChanges.email }
          : {}),
        ...(password !== undefined ? { password } : {}),
      }
      if (
        Object.keys(accountChanges).length &&
        typeof userService?.updateSellerAccount === 'function'
      ) {
        await userService.updateSellerAccount(seller.id, accountChanges)
      }
      if (
        isActive !== undefined &&
        typeof userService?.setSellerActive === 'function'
      ) {
        await userService.setSellerActive(seller.id, isActive)
      }

      const account = await userService?.getSellerAccount?.(seller.id)
      response.json({ ...seller, isActive: account?.isActive ?? seller.isActive ?? null })
    }),
  )

  router.delete(
    '/:id',
    asyncHandler(async (request, response) => {
      const account = await userService?.getSellerAccount?.(request.params.id)
      if (account && typeof userService?.setSellerActive === 'function') {
        if (account.isActive) {
          await userService.setSellerActive(request.params.id, false)
        }
      } else {
        await referenceService.deleteSeller(request.params.id)
      }
      response.status(204).end()
    }),
  )

  return router
}
