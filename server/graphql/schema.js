import { GraphQLError, buildSchema, graphql } from 'graphql'
import { HttpError } from '../errors.js'
import { requireUserAdmin } from '../middleware/userAdminAuth.js'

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
    createOrder(input: CreateOrderInput!, idempotencyKey: String): Order!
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
    console.error('GraphQL request failed:', error)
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
      resolveSafely(() => {
        requireUserAdmin(context.authorization)
        return referenceService.listSellers().then((sellers) =>
          sellers.map(toSellerResponse),
        )
      }),
    seller: ({ id }, context) =>
      resolveSafely(() => {
        requireUserAdmin(context.authorization)
        return referenceService.getSeller(id).then(toSellerResponse)
      }),
    createOrder: ({ input, idempotencyKey }, context) =>
      resolveSafely(async () => {
        const auth = await authService.authenticate(context.authorization)
        const result = await orderService.createOrder(
          input,
          idempotencyKey,
          undefined,
          auth.sellerId,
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
      resolveSafely(() => {
        requireUserAdmin(context.authorization)
        return userService.listUsers(args)
      }),
    user: ({ id }, context) =>
      resolveSafely(() => {
        requireUserAdmin(context.authorization)
        return userService.getUser(id)
      }),
    createUser: ({ input }, context) =>
      resolveSafely(() => {
        requireUserAdmin(context.authorization)
        return userService.createUser(input)
      }),
    updateUser: ({ id, input }, context) =>
      resolveSafely(() => {
        requireUserAdmin(context.authorization)
        return userService.updateUser(id, input)
      }),
    deleteUser: ({ id }, context) =>
      resolveSafely(() => {
        requireUserAdmin(context.authorization)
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
    })
    response.json(result)
  }
}
