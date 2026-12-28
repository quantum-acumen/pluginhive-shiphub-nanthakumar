import { GraphQLError } from 'graphql'
import { HttpError } from '../errors.js'
import { authenticateAdmin } from '../middleware/adminAuth.js'
import { logger } from '../logger.js'

function isDatabaseUnavailable(error) {
  if (!error || typeof error !== 'object') return false
  return (
    [
      'MongooseServerSelectionError',
      'MongoServerSelectionError',
      'MongoNetworkError',
      'MongoTopologyClosedError',
      'MongoPoolClearedError',
    ].includes(error.name) ||
    ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND'].includes(error.code) ||
    (typeof error.code === 'string' &&
      (error.code.startsWith('08') || ['57P01', '57P03'].includes(error.code)))
  )
}

function toSellerResponse(seller, isActive = seller?.isActive ?? null) {
  if (!seller) return seller
  return {
    ...seller,
    carrierIds: seller.carrierIds ?? [],
    businessCategories: seller.businessCategories ?? [],
    isActive,
    createdAt:
      seller.createdAt instanceof Date
        ? seller.createdAt.toISOString()
        : seller.createdAt,
    updatedAt:
      seller.updatedAt instanceof Date
        ? seller.updatedAt.toISOString()
        : seller.updatedAt,
  }
}

async function sellerResponse(seller, loaders) {
  if (!seller) return seller
  const sellerId = String(seller.id ?? seller._id)
  const account = await loaders.sellerAccount.load(sellerId)
  return toSellerResponse(seller, account?.isActive ?? seller.isActive ?? null)
}

async function resolveSafely(resolver) {
  try {
    return await resolver()
  } catch (error) {
    if (error instanceof GraphQLError) throw error
    if (error instanceof HttpError) {
      throw new GraphQLError(error.message, {
        originalError: error,
        extensions: {
          code: error.code,
          ...(error.details ? { details: error.details } : {}),
        },
      })
    }
    if (isDatabaseUnavailable(error)) {
      throw new GraphQLError('A required database is currently unavailable.', {
        extensions: { code: 'DATABASE_UNAVAILABLE' },
      })
    }
    logger.error('GraphQL request failed:', error)
    throw new GraphQLError('An unexpected error occurred.', {
      extensions: { code: 'INTERNAL_ERROR' },
    })
  }
}

async function requireUser(context) {
  if (typeof context.getUser !== 'function') {
    throw new HttpError(401, 'UNAUTHORIZED', 'A valid bearer token is required.')
  }
  const user = await context.getUser()
  if (!user) throw new HttpError(401, 'UNAUTHORIZED', 'A valid bearer token is required.')
  return user
}

export function createResolvers({
  orderService,
  referenceService,
  userService,
  authService,
  searchIndex,
  userAdminApiKey,
}) {
  const admin = (context) =>
    authenticateAdmin(context.authorization, authService, userAdminApiKey)

  return {
    Query: {
      orders: (_source, args, context) => resolveSafely(async () => {
        const user = await requireUser(context)
        return orderService.listOrders(args, undefined, user.sellerId, { searchIndex })
      }),
      order: (_source, { id }, context) => resolveSafely(async () => {
        const user = await requireUser(context)
        return orderService.getOrder(id, undefined, user.sellerId)
      }),
      sellers: (_source, _args, context) => resolveSafely(async () => {
        await admin(context)
        const sellers = await referenceService.listSellers()
        return Promise.all(sellers.map((seller) => sellerResponse(seller, context.loaders)))
      }),
      seller: (_source, { id }, context) => resolveSafely(async () => {
        await admin(context)
        return sellerResponse(await referenceService.getSeller(id), context.loaders)
      }),
      users: (_source, args, context) => resolveSafely(async () => {
        await admin(context)
        return userService.listUsers(args)
      }),
      user: (_source, { id }, context) => resolveSafely(async () => {
        await admin(context)
        return userService.getUser(id)
      }),
    },
    Mutation: {
      // Order Step 07A -> Read the mutation argument idempotencyKey and resolve the authenticated user before creation.
      createOrder: (_source, { input, sellerId, idempotencyKey }, context) =>
        resolveSafely(async () => {
          const user = await requireUser(context)
          // Order Step 08A -> Enforce seller ownership or Admin assignment and check the seller reference and account.
          const assignedSellerId = user.role === 'admin' ? sellerId : user.sellerId
          if (user.role !== 'admin' && sellerId && sellerId !== user.sellerId) {
            throw new HttpError(403, 'FORBIDDEN', 'Sellers can only create orders assigned to their own account.')
          }
          if (typeof assignedSellerId !== 'string') {
            throw new HttpError(
              400,
              'SELLER_ASSIGNMENT_REQUIRED',
              'A seller account is required to create an order.',
            )
          }
          const seller = await referenceService.getSeller(assignedSellerId)
          if (typeof userService.getSellerAccount === 'function') {
            const account = await userService.getSellerAccount(assignedSellerId)
            if (!(account?.isActive ?? seller.isActive)) {
              throw new HttpError(
                409,
                'SELLER_ACCOUNT_INACTIVE',
                'Orders can only be assigned to an active seller account.',
              )
            }
          }
          const result = await orderService.createOrder(
            input,
            idempotencyKey,
            undefined,
            assignedSellerId,
          )
          if (user.role === 'admin' && !result.replayed) {
            logger.info('Admin created order', { actor: user.userId, orderId: result.order.id, sellerId: assignedSellerId })
          }
          // Order Step 16A.1 -> Return the created or replayed order to GraphQL for field selection.
          return result.order
        }),
      // Order Update Step 03 -> Authenticate the editor and pass their seller scope into the update service.
      updateOrder: (_source, { id, input }, context) => resolveSafely(async () => {
        const user = await requireUser(context)
        return orderService.updateOrder(id, input, undefined, user.sellerId)
      }),
      updateOrderStatus: (_source, { id, status }, context) =>
        resolveSafely(async () => {
          const user = await requireUser(context)
          if (status === 'Cancelled') {
            if (user.role !== 'admin') throw new HttpError(403, 'FORBIDDEN', 'Admin access is required.')
            // Cancellation Step 02 -> Pass the authenticated Admin identity to the cancellation service for its audit record.
            return orderService.cancelOrder(id, user)
          }
          return orderService.updateOrderStatus(
            id,
            { status },
            undefined,
            user.sellerId,
          )
        }),
      createUser: (_source, { input }, context) => resolveSafely(async () => {
        await admin(context)
        return userService.createUser(input)
      }),
      updateUser: (_source, { id, input }, context) => resolveSafely(async () => {
        await admin(context)
        return userService.updateUser(id, input)
      }),
      deleteUser: (_source, { id }, context) => resolveSafely(async () => {
        await admin(context)
        return userService.deleteUser(id)
      }),
    },
    Order: {
      seller: (order, _args, context) => resolveSafely(async () => {
        const user = await requireUser(context)
        if (user.role !== 'admin' && String(order.sellerId) !== String(user.sellerId)) {
          return null
        }
        if (order.sellerId === undefined || order.sellerId === null) return null
        const seller = await context.loaders.seller.load(order.sellerId)
        return sellerResponse(seller, context.loaders)
      }),
    },
  }
}
