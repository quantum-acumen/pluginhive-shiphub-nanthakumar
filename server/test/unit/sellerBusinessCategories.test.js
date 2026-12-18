import { validateFields } from '../../utils/validations.js'

test('accepts multiple seller categories and trims a custom category', () => {
  const businessCategories = ['Clothing and Apparel', 'Electronics', 'Footwear', 'Other']
  expect(validateFields({ businessCategories, otherBusinessCategory: '  Instruments ' }, 'seller', true))
    .toEqual({ businessCategories, otherBusinessCategory: 'Instruments' })
})

test('clearing Other also clears its custom category', () => {
  expect(validateFields({ businessCategories: ['Footwear'] }, 'seller', true))
    .toEqual({ businessCategories: ['Footwear'], otherBusinessCategory: null })
})

test.each([
  { businessCategories: 'Electronics' },
  { businessCategories: ['Unknown category'] },
  { businessCategories: ['Footwear', 'Footwear'] },
  { businessCategories: ['Other'] },
  { businessCategories: ['Other'], otherBusinessCategory: 'electronics' },
  { businessCategories: ['Other'], otherBusinessCategory: 'x'.repeat(81) },
  { businessCategories: ['Other'], otherBusinessCategory: 'One\nTwo' },
  { businessCategories: ['Footwear'], otherBusinessCategory: 'Instruments' },
  { otherBusinessCategory: 'Instruments' },
])('rejects invalid category configuration %j', (input) => {
  expect(() => validateFields(input, 'seller', true)).toThrow(expect.objectContaining({
    status: 400, code: 'INVALID_SELLER_BUSINESS_CATEGORIES',
  }))
})
