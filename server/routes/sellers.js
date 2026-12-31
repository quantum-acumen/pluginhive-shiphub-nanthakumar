import { Router } from 'express'
import { asyncHandler } from '../controllers/asyncHandler.js'
import { createAdminAuth } from '../middleware/adminAuth.js'
import { adminActor } from '../middleware/adminAuth.js'
import { logger } from '../logger.js'
import { legacyNumericSellerIdPattern, sellerUuidPattern } from '../utils/regex.js'
import { sellerBusinessCategories } from '../services/sellerBusinessCategories.js'



export function createSellersRouter(
  referenceService,
  authenticate,
  { userService, authService, registrationLimit } = {},
) {
  const router = Router()
  router.use(authenticate ?? createAdminAuth(authService))

  router.get('/business-categories', (_request, response) => {
    response.json({ data: sellerBusinessCategories })
  })

  router.get(
    '/',
    asyncHandler(async (request, response) => {
      if (Object.keys(request.query).length && referenceService.listSellersPage && userService?.getSellerStatuses) {
        response.set('Cache-Control', 'no-store').json(await referenceService.listSellersPage(request.query, userService.getSellerStatuses))
        return
      }
      const sellers = await referenceService.listSellers()
      if (userService?.getSellerStatuses) {
        const ids = sellers.map(({ id }) => String(id))
        const accounts = ids.length ? await userService.getSellerStatuses(ids) : []
        const status = new Map(accounts.map((account) => [String(account.sellerId), account.isActive]))
        return response.json({ data: sellers.map((seller) => ({
          ...seller, isActive: status.get(String(seller.id)) ?? seller.isActive ?? null,
        })) })
      }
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
    ...(registrationLimit ? [registrationLimit] : []),
    asyncHandler(async (request, response) => {
      if (typeof request.body?.password === 'string' && authService) {
        const { carrierIds, businessCategories, otherBusinessCategory, ...registration } = request.body
        const categoryInput = {
          ...(Object.hasOwn(request.body, 'businessCategories') ? { businessCategories } : {}),
          ...(Object.hasOwn(request.body, 'otherBusinessCategory') ? { otherBusinessCategory } : {}),
        }
        const { user } = await authService.registerSeller(registration, {
          carrierIds, actor: adminActor(request.auth), ...categoryInput,
        })
        const seller = await referenceService.getSeller(user.sellerId)
        response.status(201).json({ ...seller, isActive: true })
        return
      }
      response.status(201).json(await referenceService.createSeller(request.body, adminActor(request.auth)))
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
        seller = await referenceService.updateSeller(request.params.id, sellerChanges, adminActor(request.auth))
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
        if (password !== undefined) {
          logger.info('Admin set seller temporary password', { sellerId: seller.id, actor: adminActor(request.auth) })
        }
      }
      if (
        isActive !== undefined &&
        typeof userService?.setSellerActive === 'function'
      ) {
        await userService.setSellerActive(seller.id, isActive)
        logger.info('Admin seller account status changed', { sellerId: seller.id, actor: adminActor(request.auth), isActive })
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
          logger.info('Admin seller account status changed', { sellerId: request.params.id, actor: adminActor(request.auth), isActive: false })
        }
      } else {
        await referenceService.deleteSeller(request.params.id)
        logger.info('Admin removed seller reference', { sellerId: request.params.id, actor: adminActor(request.auth) })
      }
      response.status(204).end()
    }),
  )

  return router
}
