import { HttpError } from '../errors.js'

export const sellerBusinessCategories = Object.freeze([
  'Clothing and Apparel',
  'Electronics',
  'Footwear',
  'Fashion and Accessories',
  'Beauty and Personal Care',
  'Health and Wellness',
  'Food and Beverages',
  'Grocery',
  'Home and Kitchen',
  'Furniture',
  'Books and Stationery',
  'Sports and Fitness',
  'Toys and Games',
  'Jewellery',
  'Automotive and Spare Parts',
  'Industrial Equipment',
  'Pet Supplies',
  'Other',
])

export function validateSellerBusinessCategories({ businessCategories, otherBusinessCategory }) {
  const invalid = (message) => new HttpError(400, 'INVALID_SELLER_BUSINESS_CATEGORIES', message)

  if (!Array.isArray(businessCategories) || businessCategories.length > sellerBusinessCategories.length ||
      !businessCategories.every((category) => sellerBusinessCategories.includes(category)) ||
      new Set(businessCategories).size !== businessCategories.length) {
    throw invalid('Choose valid seller business categories.')
  }
  if (!businessCategories.includes('Other')) {
    if (otherBusinessCategory != null && otherBusinessCategory !== '') {
      throw invalid('Select Other to enter a custom business category.')
    }
    return { businessCategories, otherBusinessCategory: null }
  }
  const custom = typeof otherBusinessCategory === 'string' ? otherBusinessCategory.trim() : ''
  if (!custom || custom.length > 80 || [...custom].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
      sellerBusinessCategories.some((category) => category.toLowerCase() === custom.toLowerCase())) {
    throw invalid('Enter a new custom category of 1 to 80 characters when selecting Other.')
  }
  return { businessCategories, otherBusinessCategory: custom }
}
