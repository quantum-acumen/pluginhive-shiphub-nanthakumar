import { HttpError } from '../errors.js'
import { isValidDate, validateId } from '../utils/commons.js'
import { parseOrderListQuery } from '../utils/validations.js'
import { sellerBusinessCategories } from './sellerBusinessCategories.js'

export async function listReferencePage(repository, kind, query, getAccountStatuses) {
  const { page, pageSize } = parseOrderListQuery(query)
  const { status, sort = kind === 'seller' ? 'newest' : 'name' } = query
  if ((status !== undefined && !['active', 'inactive'].includes(status)) ||
      !['name', 'newest', 'oldest'].includes(sort)) {
    throw new HttpError(400, 'INVALID_FILTER', 'Select a valid status and sort order.')
  }
  function text(key, limit) {
    const value = query[key]
    if (value === undefined) return null
    if (typeof value !== 'string' || value.length > limit || value.includes(String.fromCharCode(0))) {
      throw new HttpError(400, 'INVALID_FILTER', `Invalid ${key} filter.`)
    }
    return value.trim() || null
  }
  const name = text('name', 120)
  const service = text('service', 120)
  const email = text('email', 254)
  const businessCategory = kind === 'seller' ? text('businessCategory', 80) : null
  const otherBusinessCategory = kind === 'seller' ? text('otherBusinessCategory', 80) : null
  if ((businessCategory && !sellerBusinessCategories.includes(businessCategory)) ||
      (otherBusinessCategory && businessCategory !== 'Other')) {
    throw new HttpError(400, 'INVALID_FILTER', 'Select a valid seller business category.')
  }
  const assignmentId = kind === 'seller' ? query.carrierId : query.sellerId
  if (assignmentId !== undefined) validateId(assignmentId)
  const { createdFrom = null, createdTo = null } = query
  if ((createdFrom !== null && !isValidDate(createdFrom)) ||
      (createdTo !== null && !isValidDate(createdTo)) || (createdFrom && createdTo && createdFrom > createdTo)) {
    throw new HttpError(400, 'INVALID_FILTER', 'Enter a valid creation date range.')
  }
  const isActive = status === undefined ? null : status === 'active'
  const allStatuses = kind === 'seller' && isActive !== null ? await getAccountStatuses() : null
  const { data, total } = await repository({ page, pageSize, isActive, sort, name, email,
    businessCategory, otherBusinessCategory,
    service, assignmentId: assignmentId ?? null, createdFrom, createdTo,
    activeIds: allStatuses?.filter((item) => item.isActive).map(({ sellerId }) => sellerId) ?? [],
    inactiveIds: allStatuses?.filter((item) => item.isActive === false).map(({ sellerId }) => sellerId) ?? [],
  })
  if (kind === 'carrier') return { data, pagination: { page, pageSize, totalPages: Math.ceil(total / pageSize) } }
  const statuses = new Map((allStatuses ?? await getAccountStatuses(data.map(({ id }) => id)))
    .map(({ sellerId, isActive: active }) => [sellerId, active]))
  return { data: data.map((seller) => ({ ...seller, isActive: statuses.get(seller.id) ?? seller.isActive })),
    pagination: { page, pageSize, totalPages: Math.ceil(total / pageSize) } }
}
