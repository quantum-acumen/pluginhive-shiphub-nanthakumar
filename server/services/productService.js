import { Product } from '../models/Product.js'
import { HttpError } from '../errors.js'

function response(product) {
  return { id: String(product._id), name: product.name, category: product.category }
}

export async function listSellerProducts(sellerId) {
  return (await Product.find({ sellerId }).sort({ name: 1, category: 1 }).lean()).map(response)
}

export async function addSellerProduct(sellerId, input) {
  const fields = ['name', 'category']
  if (!fields.every((field) => typeof input?.[field] === 'string' && input[field].trim().length > 0 &&
      input[field].trim().length <= 120 && ![...input[field].trim()].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))) {
    throw new HttpError(400, 'INVALID_PRODUCT', 'Enter a product name and category of up to 120 characters.')
  }
  const filter = { sellerId, name: input.name.trim(), category: input.category.trim() }
  try {
    return response(await Product.findOneAndUpdate(filter, { $setOnInsert: filter },
      { upsert: true, returnDocument: 'after' }).lean())
  } catch (error) {
    if (error.code !== 11000) throw error
    return response(await Product.findOne(filter).lean())
  }
}

export async function sellerProductSnapshot(productId, sellerId) {
  if (!productId) return {}
  const product = sellerId && await Product.findOne({ _id: productId, sellerId }).lean()
  if (!product) throw new HttpError(403, 'PRODUCT_NOT_PERMITTED', 'Select a product that belongs to the assigned seller.')
  return { productName: product.name, productCategory: product.category }
}
