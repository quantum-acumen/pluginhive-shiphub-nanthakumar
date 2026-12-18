import mongoose from 'mongoose'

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


export const User = mongoose.model('User', userSchema)
