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

export async function graphqlRequest<TData, TVariables extends object>(
  query: string,
  variables: TVariables,
): Promise<TData> {
  const response = await request<GraphQLResponse<TData>>('/graphql', {
    method: 'POST',
    body: JSON.stringify({ query, variables }),
  })

  if (response.errors?.length) {
    const firstError = response.errors[0]
    const error = new ApiError(firstError.message)
    error.code = firstError.extensions?.code
    error.details = firstError.extensions?.details
    if (error.code === 'UNAUTHORIZED' || error.code === 'UNAUTHENTICATED') {
      error.status = 401
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('shiphub:unauthorized'))
      }
    } else if (error.code === 'FORBIDDEN') {
      error.status = 403
    }
    throw error
  }

  if (!response.data) throw new ApiError('The GraphQL response did not contain data.')
  return response.data
}
