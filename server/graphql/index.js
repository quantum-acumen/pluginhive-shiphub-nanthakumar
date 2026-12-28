import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildSchema, execute, GraphQLError, parse, specifiedRules, validate } from 'graphql'
import { createLoaders } from './loaders.js'
import { createResolvers } from './resolvers.js'

const schemaPath = fileURLToPath(new URL('./schema.graphql', import.meta.url))
const schemaSource = readFileSync(schemaPath, 'utf8')
export const schema = buildSchema(schemaSource)
export const MAX_GRAPHQL_DEPTH = 5

export function createDepthLimitRule(maxDepth = MAX_GRAPHQL_DEPTH) {
  return (context) => {
    const fragments = new Map(
      context.getDocument().definitions
        .filter((definition) => definition.kind === 'FragmentDefinition')
        .map((fragment) => [fragment.name.value, fragment]),
    )

    function deepestSelection(selectionSet, depth, fragmentStack) {
      let deepest = { depth, node: selectionSet }
      for (const selection of selectionSet?.selections ?? []) {
        if (selection.kind === 'Field') {
          const nextDepth = depth + 1
          if (nextDepth > deepest.depth) deepest = { depth: nextDepth, node: selection }
          if (selection.selectionSet) {
            const child = deepestSelection(selection.selectionSet, nextDepth, fragmentStack)
            if (child.depth > deepest.depth) deepest = child
          }
        } else if (selection.kind === 'InlineFragment') {
          const nested = deepestSelection(selection.selectionSet, depth, fragmentStack)
          if (nested.depth > deepest.depth) deepest = nested
        } else if (selection.kind === 'FragmentSpread' && !fragmentStack.has(selection.name.value)) {
          const fragment = fragments.get(selection.name.value)
          if (fragment) {
            const nextStack = new Set(fragmentStack)
            nextStack.add(selection.name.value)
            const nested = deepestSelection(fragment.selectionSet, depth, nextStack)
            if (nested.depth > deepest.depth) deepest = nested
          }
        }
      }
      return deepest
    }

    return {
      OperationDefinition(operation) {
        const deepest = deepestSelection(operation.selectionSet, 0, new Set())
        if (deepest.depth > maxDepth) {
          context.reportError(new GraphQLError(
            `GraphQL operation exceeds the maximum depth of ${maxDepth}.`,
            {
              nodes: deepest.node,
              extensions: { code: 'GRAPHQL_DEPTH_LIMIT_EXCEEDED', maxDepth },
            },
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
  searchIndex,
  userAdminApiKey = process.env.USER_ADMIN_API_KEY,
}) {
  const resolverMap = createResolvers({
    orderService,
    referenceService,
    userService,
    authService,
    searchIndex,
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

  const validationRules = [...specifiedRules, createDepthLimitRule()]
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
      document = parse(query)
    } catch (error) {
      response.json({ errors: [error] })
      return
    }
    const validationErrors = validate(executableSchema, document, validationRules)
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
