import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { HttpError } from '../errors.js'
import { logger } from '../logger.js'
import { User } from '../models/users.js'
import { emailPattern, referenceIdPattern } from '../utils/regex.js'
import { hashUserPassword, verifyUserPassword } from './userService.js'
import { validateNewPassword } from './authService.js'
import { parseOrderListQuery } from '../utils/validations.js'

const minute = 60_000
const statuses = ['Pending', 'Approved', 'Rejected', 'Expired', 'Completed']
const identity = { role: 'seller', isActive: true }
const digest = (token) => createHash('sha256').update(token).digest('hex')
const invalidToken = () => new HttpError(400, 'INVALID_RESET_LINK', 'This password reset link is invalid or has expired.')
const changed = () => new HttpError(409, 'RESET_REQUEST_CHANGED', 'This request changed. Refresh the list and try again.')

function audit(resetId, status, actor, at, reason) {
  return { $each: [{ resetId, status, actor, at, ...(reason ? { reason } : {}) }], $slice: -100 }
}

function snapshot(user) {
  const { id, status, requestedAt, expiresAt, reviewedBy, reviewedAt, completedAt, reason, delivery } = user.passwordReset
  return { id, status, requestedAt, expiresAt, reviewedBy, reviewedAt, completedAt, reason, delivery,
    name: user.name, email: user.email, sellerId: user.sellerId, accountActive: user.isActive }
}

export function createPasswordResetService({ referenceService, notifySeller, notifyAdmin, invalidateSessions }) {
  async function linked(user) {
    if (!user?.sellerId) return false
    try {
      return Boolean(await referenceService.getSeller(user.sellerId))
    } catch (error) {
      if (error.status === 404) return false
      throw error
    }
  }

  async function expire(user) {
    const reset = user.passwordReset
    const now = new Date()
    if (!reset || !['Pending', 'Approved'].includes(reset.status) || reset.expiresAt > now) return
    await User.updateOne({ _id: user._id, 'passwordReset.id': reset.id, 'passwordReset.status': reset.status,
      'passwordReset.expiresAt': { $lte: now } }, {
      $set: { 'passwordReset.status': 'Expired' },
      $unset: { 'passwordReset.tokenHash': 1 },
      $push: { passwordResetAudit: audit(reset.id, 'Expired', 'system', now) },
    })
  }

  async function approvedUser(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw invalidToken()
    const query = { ...identity, 'passwordReset.tokenHash': digest(token), 'passwordReset.status': 'Approved',
      'passwordReset.expiresAt': { $gt: new Date() }, $expr: { $and: [
        { $eq: ['$email', '$passwordReset.email'] },
        { $eq: [{ $ifNull: ['$passwordVersion', null] }, '$passwordReset.passwordVersion'] },
      ] } }
    const user = await User.findOne(query).select('+passwordReset +password').lean()
    if (!(await linked(user))) throw invalidToken()
    return { user, query }
  }

  return {
    async request(input) {
      const started = Date.now()
      const email = typeof input?.email === 'string' && input.email.length <= 254 ? input.email.trim().toLowerCase() : ''
      if (!emailPattern.test(email)) throw new HttpError(400, 'INVALID_EMAIL', 'Enter a valid email address.')
      try {
        const user = await User.findOne({ ...identity, email }).select('+passwordReset').lean()
        if (!(await linked(user))) return
        await expire(user)
        const now = new Date()
        const reset = { id: randomUUID(), status: 'Pending', email, requestedAt: now,
          expiresAt: new Date(+now + 48 * 60 * minute), passwordVersion: user.passwordVersion ?? null }
        // Password Reset Step 02 -> Record one pending request and an audit entry in a single MongoDB write.
        const { modifiedCount } = await User.updateOne({
          _id: user._id, email, ...identity, passwordVersion: user.passwordVersion ?? null,
          'passwordReset.status': { $nin: ['Pending', 'Approved'] },
          $or: [{ 'passwordReset.requestedAt': { $exists: false } },
            { 'passwordReset.requestedAt': { $lte: new Date(+now - 15 * minute) } }],
        }, { $set: { passwordReset: reset }, $push: { passwordResetAudit: audit(reset.id, 'Pending', 'seller', now) } })
        if (modifiedCount) {
          logger.info('Seller password reset requested', { requestId: reset.id })
          notifyAdmin()
        }
      } finally {
        await delay(Math.max(0, 200 - (Date.now() - started)))
      }
    },
    async list(query) {
      const { page, pageSize } = parseOrderListQuery(query)
      const { status = 'Pending' } = query
      if (status !== 'all' && !statuses.includes(status)) throw new HttpError(400, 'INVALID_FILTER', 'Select a valid request status.')
      const expired = await User.find({ role: 'seller', 'passwordReset.status': { $in: ['Pending', 'Approved'] },
        'passwordReset.expiresAt': { $lte: new Date() } }).select('+passwordReset').lean().cursor()
      for await (const user of expired) await expire(user)
      const filter = { role: 'seller', 'passwordReset.status': status === 'all' ? { $in: statuses } : status }
      const [users, count] = await Promise.all([
        User.find(filter).select('+passwordReset').sort({ 'passwordReset.requestedAt': -1, _id: -1 })
          .skip((page - 1) * pageSize).limit(pageSize).lean(),
        User.countDocuments(filter),
      ])
      return { data: users.map(snapshot), pagination: { page, pageSize, totalPages: Math.ceil(count / pageSize) } }
    },
    async review(id, input, actor) {
      if (!referenceIdPattern.test(id)) throw new HttpError(400, 'INVALID_ID', 'Invalid reset request ID.')
      const { decision, verified } = input ?? {}
      const reason = typeof input?.reason === 'string' ? input.reason.trim() : ''
      if ((decision !== 'approve' && decision !== 'reject' && decision !== 'resend') ||
          (decision === 'approve' && verified !== true) ||
          (decision === 'reject' && (!reason || reason.length > 500))) {
        throw new HttpError(400, 'INVALID_REVIEW', 'Verify the seller before approval, or enter a rejection reason.')
      }
      // Password Reset Step 03 -> Confirm the request still belongs to the current account and its registered email.
      const user = await User.findOne({ 'passwordReset.id': id, ...identity }).select('+passwordReset').lean()
      if (!(await linked(user))) throw changed()
      const reset = user.passwordReset
      await expire(user)
      const now = new Date()
      const resend = decision === 'resend'
      const rejecting = decision === 'reject' || (resend && reset.status === 'Rejected')
      if (reset.email !== user.email || (reset.passwordVersion ?? null) !== (user.passwordVersion ?? null) ||
          (!resend && (reset.status !== 'Pending' || reset.expiresAt <= now)) ||
          (resend && !['Approved', 'Rejected'].includes(reset.status)) ||
          (resend && reset.status === 'Approved' && reset.expiresAt <= now) ||
          (resend && reset.deliveryAttemptAt && +now - reset.deliveryAttemptAt < minute)) throw changed()

      if (!notifySeller) throw new HttpError(503, 'RESET_DELIVERY_UNAVAILABLE', 'Password reset email delivery is unavailable.')
      const token = rejecting ? null : randomBytes(32).toString('base64url')
      const status = rejecting ? 'Rejected' : 'Approved'
      const deliveryId = randomUUID()
      const filter = { _id: user._id, ...identity, email: reset.email, passwordVersion: reset.passwordVersion,
        'passwordReset.id': id, 'passwordReset.status': reset.status,
        'passwordReset.deliveryId': reset.deliveryId ?? null }
      const update = { 'passwordReset.status': status, 'passwordReset.delivery': 'Sending',
        'passwordReset.deliveryId': deliveryId, 'passwordReset.deliveryAttemptAt': now,
        ...(!resend ? { 'passwordReset.reviewedBy': actor, 'passwordReset.reviewedAt': now } : {}),
        ...(decision === 'reject' ? { 'passwordReset.reason': reason } : {}),
        ...(token ? { 'passwordReset.tokenHash': digest(token), 'passwordReset.expiresAt': new Date(+now + 30 * minute) } : {}) }
      // Password Reset Step 04 -> Commit the admin decision and store only a digest of the single-use token.
      const saved = await User.findOneAndUpdate(filter, { $set: update, $push: {
        passwordResetAudit: audit(id, resend ? 'Delivery retried' : status, actor, now, decision === 'reject' ? reason : ''),
      } }, { returnDocument: 'after' }).select('+passwordReset').lean()
      if (!saved) throw changed()
      logger.info('Admin reviewed seller password reset', { requestId: id, actor, status, resend })
      let delivery = 'Sent'
      try {
        await notifySeller({ email: reset.email, token, requestId: id, deliveryId })
      } catch {
        delivery = 'Failed'
        logger.warn('Seller password reset email delivery failed', { requestId: id })
      }
      await User.updateOne({ _id: user._id, 'passwordReset.id': id, 'passwordReset.deliveryId': deliveryId },
        { $set: { 'passwordReset.delivery': delivery } })
      return { ...snapshot(saved), delivery }
    },
    async validate(token) {
      await approvedUser(token)
    },
    async complete(token, passwords) {
      const { user, query } = await approvedUser(token)
      validateNewPassword(passwords, user.email)
      if (await verifyUserPassword(passwords.password, user.password)) {
        throw new HttpError(400, 'PASSWORD_UNCHANGED', 'Choose a different password.')
      }
      const password = await hashUserPassword(passwords.password)
      const now = new Date()
      // Password Reset Step 06 -> Consume the approved token and rotate the session version in one credential update.
      const { modifiedCount } = await User.updateOne({ ...query, _id: user._id, password: user.password,
        'passwordReset.expiresAt': { $gt: now } }, {
        $set: { password, passwordVersion: randomUUID(), mustChangePassword: false,
          'passwordReset.status': 'Completed', 'passwordReset.completedAt': now },
        $unset: { 'passwordReset.tokenHash': 1 },
        $push: { passwordResetAudit: audit(user.passwordReset.id, 'Completed', 'seller', now) },
      })
      if (!modifiedCount) throw invalidToken()
      invalidateSessions(String(user._id))
      logger.info('Seller password reset completed', { requestId: user.passwordReset.id })
    },
  }
}
