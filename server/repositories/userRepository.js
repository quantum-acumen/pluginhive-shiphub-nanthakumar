import { User } from '../models/users.js'

export const userRepository = {
  create: (user) => User.create(user),
  findById: (id) => User.findById(id).lean(),
  findByEmail: (email) => User.findOne({ email }).lean(),
  findBySellerId: (sellerId) => User.findOne({ sellerId }).lean(),
  findSellerStatuses: (ids) => User.find({
    role: 'seller', sellerId: ids ? { $in: ids } : { $ne: null },
  }).select('sellerId isActive').lean(),
  findCredentialsByEmail: (email) =>
    User.findOne({ email }).select('+password').lean(),
  findCredentialsById: (id) => User.findById(id).select('+password').lean(),
  updateCredentials: (id, expected, changes) =>
    User.findOneAndUpdate(
      { _id: id, isActive: true, ...expected },
      { $set: changes },
      { new: true, runValidators: true },
    ).lean(),
  update: (id, user) =>
    User.findByIdAndUpdate(id, user, { new: true, runValidators: true }).lean(),
  delete: (id) => User.findByIdAndDelete(id).lean(),
  listPage: async (skip, limit) => {
    const [users, totalRecords] = await Promise.all([
      User.find()
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      User.countDocuments(),
    ])
    return { users, totalRecords }
  },
}
