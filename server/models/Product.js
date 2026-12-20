import mongoose from 'mongoose'

const productSchema = new mongoose.Schema({
  sellerId: { type: String, required: true },
  name: { type: String, required: true },
  category: { type: String, required: true },
}, { timestamps: true })

productSchema.index({ sellerId: 1, name: 1, category: 1 }, { unique: true })

export const Product = mongoose.model('Product', productSchema)
