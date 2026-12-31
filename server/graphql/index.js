import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildSchema, execute, GraphQLError, parse, specifiedRules, validate } from 'graphql'
import { createLoaders } from './loaders.js'
import { createResolvers } from './resolvers.js'

const schemaPath = fileURLToPath(new URL('./schema.graphql', import.meta.url))
const schemaSource = readFileSync(schemaPath, 'utf8')
export const schema = buildSchema(schemaSource)
export const MAX_GRAPHQL_DEPTH = 5
const maxSelections = 400
const maxCost = 10_000
const listMultipliers = { orders: 100, users: 100, sellers: 100 }

export function createDepthLimitRule(maxDepth = MAX_GRAPHQL_DEPTH) {
  return (context) => {
    const fragments = new Map(
      context.getDocument().definitions
        .filter((definition) => definition.kind === 'FragmentDefinition')
        .map((fragment) => [fragment.name.value, fragment]),
    )

    function checkSelections(selectionSet, depth, fragmentStack, costMultiplier, budget) {
      for (const selection of selectionSet?.selections ?? []) {
        if (++budget.selections > maxSelections || budget.cost > maxCost) {
          return { node: selection, code: 'GRAPHQL_COST_LIMIT_EXCEEDED' }
        }
        let violation
        if (selection.kind === 'Field') {
          const nextDepth = depth + 1
          if (nextDepth > maxDepth) return { node: selection, code: 'GRAPHQL_DEPTH_LIMIT_EXCEEDED' }
          budget.cost += costMultiplier
          if (budget.cost > maxCost) return { node: selection, code: 'GRAPHQL_COST_LIMIT_EXCEEDED' }
          if (selection.selectionSet) {
            const multiplier = depth === 0 && Object.hasOwn(listMultipliers, selection.name.value)
              ? listMultipliers[selection.name.value] : 1
            violation = checkSelections(selection.selectionSet, nextDepth, fragmentStack, costMultiplier * multiplier, budget)
          }
        } else if (selection.kind === 'InlineFragment') {
          violation = checkSelections(selection.selectionSet, depth, fragmentStack, costMultiplier, budget)
        } else if (selection.kind === 'FragmentSpread' && !fragmentStack.has(selection.name.value)) {
          const fragment = fragments.get(selection.name.value)
          if (fragment) {
            fragmentStack.add(selection.name.value)
            violation = checkSelections(fragment.selectionSet, depth, fragmentStack, costMultiplier, budget)
            fragmentStack.delete(selection.name.value)
          }
        }
        if (violation) return violation
      }
    }

    return {
      OperationDefinition(operation) {
        const violation = checkSelections(operation.selectionSet, 0, new Set(), 1, { selections: 0, cost: 0 })
        if (violation) {
          const { node, code } = violation
          const tooDeep = code === 'GRAPHQL_DEPTH_LIMIT_EXCEEDED'
          context.reportError(new GraphQLError(
            tooDeep ? `GraphQL operation exceeds the maximum depth of ${maxDepth}.` : 'GraphQL operation exceeds the query cost limit.',
            { nodes: node, extensions: tooDeep ? { code, maxDepth } : { code } },
          ))
        }
      },
    }
  }
}

export function createGraphqlHandler({
  orderService,
  referenceService,
  userService,
  authService,
  userAdminApiKey = process.env.USER_ADMIN_API_KEY,
}) {
  const resolverMap = createResolvers({
    orderService,
    referenceService,
    userService,
    authService,
    userAdminApiKey,
  })
  // Each API instance gets its own schema because resolvers close over its
  // service objects; sharing a mutable schema would mix test/app instances.
  const executableSchema = buildSchema(schemaSource)
  for (const [typeName, fields] of Object.entries(resolverMap)) {
    const graphType = executableSchema.getType(typeName)
    if (!graphType || typeof graphType.getFields !== 'function') {
      throw new Error(`GraphQL schema is missing the ${typeName} type.`)
    }
    for (const [fieldName, resolve] of Object.entries(fields)) {
      const field = graphType.getFields()[fieldName]
      if (!field) throw new Error(`GraphQL schema is missing ${typeName}.${fieldName}.`)
      field.resolve = resolve
    }
  }

  const budgetRules = [createDepthLimitRule()]
  return async (request, response) => {
    const { query, variables, operationName } = request.body ?? {}
    if (typeof query !== 'string') {
      response.status(400).json({
        errors: [{ message: 'A GraphQL query string is required.' }],
      })
      return
    }

    let document
    try {
      document = parse(query, { maxTokens: 5_000 })
    } catch (error) {
      response.json({ errors: [error] })
      return
    }
    const budgetErrors = validate(executableSchema, document, budgetRules)
    const validationErrors = budgetErrors.length ? budgetErrors : validate(executableSchema, document, specifiedRules)
    if (validationErrors.length) {
      response.json({ errors: validationErrors })
      return
    }

    let userPromise
    const authorization = request.get('Authorization')
    const result = await execute({
      schema: executableSchema,
      document,
      variableValues: variables,
      operationName,
      contextValue: {
        authorization,
        loaders: createLoaders(referenceService, userService),
        getUser: () => {
          // Order Step 05A.1 -> Resolve the bearer token once per GraphQL request when a protected resolver asks for the user.
          userPromise ??= authService.authenticate(authorization)
          return userPromise
        },
      },
    })
    // Order Step 16A.2 -> Send selected order fields or GraphQL execution errors back to the browser.
    response.json(result)
  }
}
