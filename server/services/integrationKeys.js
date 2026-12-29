import { createHash, randomBytes } from 'node:crypto'
import mongoose from 'mongoose'
import { HttpError, notFound } from '../errors.js'
import { IntegrationKey } from '../models/IntegrationKey.js'

export const integrationScopes = ['orders:read', 'orders:write']
const limit = 90
const hash = (credential) => createHash('sha256').update(credential).digest('hex')
const unauthenticated = () => new HttpError(401, 'INVALID_API_KEY', 'A valid, active API key is required.')

function keyResponse({ _id, name, prefix, scopes, expiresAt, revokedAt, rotatedAt, lastUsedAt, createdAt }) {
  return { id: String(_id), name, prefix, scopes: scopes.filter((scope) => integrationScopes.includes(scope)),
    expiresAt, revokedAt, rotatedAt, lastUsedAt, createdAt }
}

function newCredential() {
  const key = 'shk_' + randomBytes(32).toString('base64url')
  return { key, hash: hash(key), prefix: key.slice(0, 12) }
}

export function createIntegrationKeys({ referenceService, userService, keys = IntegrationKey }) {
  async function requireActive(sellerId) {
    const [seller, account] = await Promise.all([
      referenceService.getSeller(sellerId).catch((error) => {
        if (error.status === 404) return null
        throw error
      }),
      userService.getSellerAccount(sellerId),
    ])
    if (!seller?.isActive || !account?.isActive) throw unauthenticated()
  }

  return {
    async list(sellerId) {
      return (await keys.find({ sellerId }).sort({ createdAt: -1 }).limit(100).lean()).map(keyResponse)
    },
    async create(sellerId, { name, scopes, expiresInDays } = {}) {
      await requireActive(sellerId)
      if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 ||
          !Array.isArray(scopes) || !scopes.length || scopes.some((scope) => !integrationScopes.includes(scope)) ||
          !Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
        throw new HttpError(400, 'INVALID_KEY_SETTINGS', 'Enter a name, valid scopes and an expiry between 1 and 365 days.')
      }
      const credential = newCredential()
      const record = await keys.create({
        sellerId, name: name.trim(), scopes: [...new Set(scopes)], hash: credential.hash, prefix: credential.prefix,
        expiresAt: new Date(Date.now() + expiresInDays * 86_400_000),
      })
      return { ...keyResponse(record), key: credential.key }
    },
    async rotate(sellerId, id) {
      await requireActive(sellerId)
      if (!mongoose.isObjectIdOrHexString(id)) throw notFound('API key')
      const credential = newCredential()
      const now = new Date()
      const record = await keys.findOneAndUpdate({ _id: id, sellerId, revokedAt: null, expiresAt: { $gt: now } },
        { $set: { hash: credential.hash, prefix: credential.prefix, rotatedAt: now } }, { returnDocument: 'after' }).lean()
      if (!record) throw notFound('API key')
      return { ...keyResponse(record), key: credential.key }
    },
    async revoke(sellerId, id) {
      if (!mongoose.isObjectIdOrHexString(id)) throw notFound('API key')
      await keys.updateOne({ _id: id, sellerId, revokedAt: null }, { $set: { revokedAt: new Date() } })
    },
    async authenticate(authorization, scope) {
      const token = /^Bearer (shk_[a-zA-Z0-9_-]{43})$/i.exec(authorization ?? '')?.[1]
      if (!token) throw unauthenticated()
      const now = new Date()
      const credential = { hash: hash(token), expiresAt: { $gt: now }, revokedAt: null }
      const minute = Math.floor(now.getTime() / 60_000)
      // One atomic admission update enforces the limit across API replicas.
      const record = await keys.findOneAndUpdate({
        ...credential,
        $or: [{ minute: { $lt: minute } }, { minute: { $exists: false } }, { minute, minuteCount: { $lt: limit } }],
      }, [{ $set: { minute, lastUsedAt: now, minuteCount: { $cond: [{ $eq: ['$minute', minute] }, { $add: ['$minuteCount', 1] }, 1] } } }],
      { returnDocument: 'after', updatePipeline: true }).lean()
      if (!record) {
        if (!await keys.exists(credential)) throw unauthenticated()
        throw new HttpError(429, 'API_KEY_RATE_LIMIT', 'API key rate limit exceeded. Try again in one minute.')
      }
      if (!record.scopes.includes(scope)) throw new HttpError(403, 'INSUFFICIENT_SCOPE', 'This API key does not allow this operation.')
      await requireActive(record.sellerId)
      return { role: 'seller', sellerId: record.sellerId }
    },
  }
}
