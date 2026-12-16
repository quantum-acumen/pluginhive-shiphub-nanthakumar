import mongoose from 'mongoose'

const passwordResetSchema = new mongoose.Schema({
  id: String,
  status: String,
  email: String,
  passwordVersion: String,
  requestedAt: Date,
  expiresAt: Date,
  reviewedBy: String,
  reviewedAt: Date,
  completedAt: Date,
  reason: String,
  tokenHash: String,
  delivery: String,
  deliveryId: String,
  deliveryAttemptAt: Date,
}, { _id: false })

const userSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true,
    maxlength: 120,
  },
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true,
    maxlength: 254,
  },
  password: {
    type: String,
    required: true,
    minlength: 8,
    select: false,
  },
  mustChangePassword: {
    type: Boolean,
    default: false,
  },
  passwordVersion: String,
  passwordReset: { type: passwordResetSchema, select: false },
  passwordResetAudit: { type: [mongoose.Schema.Types.Mixed], select: false, default: undefined },
  role: {
    type: String,
    enum: ['admin', 'seller', 'user'],
    default: 'user',
  },
  sellerId: {
    type: String,
    default: null,
    index: true,
  },
  isActive: {
    type: Boolean,
    default: true,
  },
  isEmailVerified: {
    type: Boolean,
    default: false,
  },
  lastLogin: {
    type: Date,
    default: null,
  },
}, {
  timestamps: true,
})

userSchema.index({ 'passwordReset.id': 1 }, { unique: true, sparse: true })
userSchema.index({ 'passwordReset.tokenHash': 1 }, { unique: true, sparse: true })
userSchema.index({ 'passwordReset.status': 1, 'passwordReset.requestedAt': -1, _id: -1 })
userSchema.index({ 'passwordReset.status': 1, 'passwordReset.expiresAt': 1 })

export const User = mongoose.model('User', userSchema)
