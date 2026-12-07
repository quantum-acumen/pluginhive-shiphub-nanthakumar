import { GraphQLError, buildSchema, defaultFieldResolver, graphql } from 'graphql'
import { HttpError } from '../errors.js'
import { authenticateAdmin } from '../middleware/adminAuth.js'
import { logger } from '../logger.js'

const schema = buildSchema(`
  type Order {
    id: ID!
    orderNumber: String!
    customerName: String!
    origin: String!
    destination: String!
    status: String!
    shipmentDate: String!
    estimatedDelivery: String!
    sellerId: ID!
    seller: Seller
    packageCount: Int!
    weightKg: Float!
    createdAt: String!
  }

  type Pagination {
    page: Int!
    pageSize: Int!
    totalRecords: Int!
    totalPages: Int!
  }

  type OrderPage {
    data: [Order!]!
    pagination: Pagination!
  }

  type Seller {
    id: ID!
    name: String!
    email: String!
    address: String
    carrierId: ID
    carrierName: String
    createdAt: String!
    updatedAt: String!
  }

  type User {
    id: ID!
    name: String!
    email: String!
    role: String!
    sellerId: ID
    isActive: Boolean!
    isEmailVerified: Boolean!
    lastLogin: String
    createdAt: String!
    updatedAt: String!
  }

  type UserPage {
    data: [User!]!
    pagination: Pagination!
  }

  input CreateOrderInput {
    customerName: String!
    origin: String!
    destination: String!
    shipmentDate: String!
    estimatedDelivery: String!
    packageCount: Int!
    weightKg: Float!
  }

  input CreateUserInput {
    name: String!
    email: String!
    password: String!
  }

  input UpdateUserInput {
    name: String
    email: String
    password: String
  }

  type Query {
    orders(page: Int = 1, pageSize: Int = 10, customerName: String): OrderPage!
    order(id: ID!): Order
    sellers: [Seller!]!
    seller(id: ID!): Seller
    users(page: Int = 1, pageSize: Int = 10): UserPage!
    user(id: ID!): User
  }

  type Mutation {
    createOrder(input: CreateOrderInput!, sellerId: ID!, idempotencyKey: String): Order!
    updateOrderStatus(id: ID!, status: String!): Order!
    createUser(input: CreateUserInput!): User!
    updateUser(id: ID!, input: UpdateUserInput!): User!
    deleteUser(id: ID!): Boolean!
  }
`)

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

function toSellerResponse(seller) {
  if (!seller) return seller
  return {
    ...seller,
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

async function resolveSafely(resolver) {
  try {
    return await resolver()
  } catch (error) {
    if (error instanceof HttpError) {
      throw new GraphQLError(error.message, {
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

export function createGraphqlHandler({
  orderService,
  referenceService,
  userService,
  authService,
  userAdminApiKey = process.env.USER_ADMIN_API_KEY,
}) {
  const rootValue = {
    orders: (args, context) =>
      resolveSafely(async () => {
        const auth = await authService.authenticate(context.authorization)
        return orderService.listOrders(args, undefined, auth.sellerId)
      }),
    order: async ({ id }, context) =>
      resolveSafely(async () => {
        const auth = await authService.authenticate(context.authorization)
        return orderService.getOrder(id, undefined, auth.sellerId)
      }),
    sellers: (_args, context) =>
      resolveSafely(async () => {
        await authenticateAdmin(context.authorization, authService, userAdminApiKey)
        return referenceService.listSellers().then((sellers) =>
          sellers.map(toSellerResponse),
        )
      }),
    seller: ({ id }, context) =>
      resolveSafely(async () => {
        await authenticateAdmin(context.authorization, authService, userAdminApiKey)
        return referenceService.getSeller(id).then(toSellerResponse)
      }),
    createOrder: ({ input, sellerId, idempotencyKey }, context) =>
      resolveSafely(async () => {
        const auth = await authService.authenticate(context.authorization)
        if (auth.role !== 'admin') {
          throw new HttpError(403, 'FORBIDDEN', 'Admin access is required to create orders.')
        }
        if (typeof sellerId !== 'string') {
          throw new HttpError(
            400,
            'SELLER_ASSIGNMENT_REQUIRED',
            'Assign the order to a seller before creating it.',
          )
        }
        await referenceService.getSeller(sellerId)
        if (typeof userService.getSellerAccount === 'function') {
          const account = await userService.getSellerAccount(sellerId)
          if (!account?.isActive) {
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
          sellerId,
        )
        return result.order
      }),
    updateOrderStatus: ({ id, status }, context) =>
      resolveSafely(async () => {
        const auth = await authService.authenticate(context.authorization)
        return orderService.updateOrderStatus(
          id,
          { status },
          undefined,
          auth.sellerId,
        )
      }),
    users: (args, context) =>
      resolveSafely(async () => {
        await authenticateAdmin(context.authorization, authService, userAdminApiKey)
        return userService.listUsers(args)
      }),
    user: ({ id }, context) =>
      resolveSafely(async () => {
        await authenticateAdmin(context.authorization, authService, userAdminApiKey)
        return userService.getUser(id)
      }),
    createUser: ({ input }, context) =>
      resolveSafely(async () => {
        await authenticateAdmin(context.authorization, authService, userAdminApiKey)
        return userService.createUser(input)
      }),
    updateUser: ({ id, input }, context) =>
      resolveSafely(async () => {
        await authenticateAdmin(context.authorization, authService, userAdminApiKey)
        return userService.updateUser(id, input)
      }),
    deleteUser: ({ id }, context) =>
      resolveSafely(async () => {
        await authenticateAdmin(context.authorization, authService, userAdminApiKey)
        return userService.deleteUser(id)
      }),
  }

  return async (request, response) => {
    const { query, variables, operationName } = request.body ?? {}
    if (typeof query !== 'string') {
      response.status(400).json({
        errors: [{ message: 'A GraphQL query string is required.' }],
      })
      return
    }

    const result = await graphql({
      schema,
      source: query,
      rootValue,
      variableValues: variables,
      operationName,
      contextValue: { authorization: request.get('Authorization') },
      fieldResolver: (source, args, context, info) => {
        if (info.parentType.name === 'Order' && info.fieldName === 'seller') {
          return resolveSafely(async () => {
            if (typeof source.sellerId !== 'string') return null
            return toSellerResponse(
              await referenceService.getSeller(source.sellerId),
            )
          })
        }
        return defaultFieldResolver(source, args, context, info)
      },
    })
    response.json(result)
  }
}
