import { getAccessToken, reportUnauthorized } from '../auth/session'
import { ApiError, request } from './request'

interface GraphQLErrorPayload {
  message: string
  extensions?: {
    code?: string
    details?: string[]
  }
}

interface GraphQLResponse<TData> {
  data?: TData | null
  errors?: GraphQLErrorPayload[]
}

const pendingQueries = new Map<string, Promise<unknown>>()

export function graphqlQuery<TData, TVariables extends object>(
  query: string,
  variables: TVariables,
  revision = 0,
): Promise<TData> {
  const key = JSON.stringify([getAccessToken(), query, variables, revision])
  const pending = pendingQueries.get(key)
  if (pending) return pending as Promise<TData>

  // Share only in-flight reads. Retries and live updates use a new revision.
  const result = graphqlRequest<TData, TVariables>(query, variables)
    .finally(() => pendingQueries.delete(key))
  pendingQueries.set(key, result)
  return result
}

export async function graphqlRequest<TData, TVariables extends object>(
  query: string,
  variables: TVariables,
): Promise<TData> {
  const token = getAccessToken()
  // Order Step 04A.2 -> Send the mutation and variables together in the JSON request body.
  const response = await request<GraphQLResponse<TData>>('/graphql', {
    method: 'POST',
    body: JSON.stringify({ query, variables }),
  })

  // Order Failure -> Surface GraphQL execution errors, including IDEMPOTENCY_CONFLICT, even on HTTP 200.
  if (response.errors?.length) {
    const firstError = response.errors[0]
    const error = new ApiError(firstError.message)
    error.code = firstError.extensions?.code
    error.details = firstError.extensions?.details
    if (error.code === 'UNAUTHORIZED' || error.code === 'UNAUTHENTICATED') {
      error.status = 401
      reportUnauthorized(token ? `Bearer ${token}` : null)
    } else if (error.code === 'FORBIDDEN') {
      error.status = 403
    }
    throw error
  }

  if (!response.data) throw new ApiError('The GraphQL response did not contain data.')
  return response.data
}
