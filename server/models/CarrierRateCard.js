import mongoose from 'mongoose'

const amount = { type: Number, required: true, min: 0, validate: Number.isFinite }

const configurationSchema = new mongoose.Schema({
  id: { type: String, required: true },
  serviceName: { type: String, required: true },
  shipmentType: { type: String, enum: ['DOMESTIC', 'INTERNATIONAL'] },
  originCountries: [String],
  destinationCountries: [String],
  surcharge: Number,
  customsProcessingFee: Number,
  estimatedDutiesAndTaxes: Number,
  zone: { type: String, required: true },
  currency: { type: String, required: true },
  pricingType: { type: String, enum: ['linear', 'slab'], required: true },
  basePrice: Number,
  pricePerKg: Number,
  slabs: [{ _id: false, fromKg: Number, toKg: Number, price: Number }],
  minimumWeightKg: { type: Number, required: true },
  maximumWeightKg: { type: Number, required: true },
  volumetricDivisor: { type: Number, required: true },
  roundingIncrementKg: { type: Number, required: true },
  maximumDimensions: { lengthCm: Number, widthCm: Number, heightCm: Number },
  origins: [String],
  destinations: [String],
  productCategories: [String],
  deliveryDays: { type: Number, required: true },
  effectiveStart: { type: String, required: true },
  effectiveEnd: String,
  isActive: { type: Boolean, required: true },
  revision: { type: Number, required: true },
  createdBy: { type: String, required: true },
  updatedBy: { type: String, required: true },
  createdAt: { type: Date, required: true },
  updatedAt: { type: Date, required: true },
}, { _id: false })

const carrierRateCardSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, match: /^[a-z0-9_-]+$/ },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    serviceName: { type: String, required: true, trim: true, maxlength: 120 },
    currency: { type: String, required: true, match: /^[A-Z]{3}$/ },
    basePrice: { ...amount },
    pricePerKg: { ...amount },
    volumetricFactor: { ...amount },
    deliveryDays: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    maximumWeightKg: {
      type: Number,
      required: true,
      validate: {
        validator: (weight) => Number.isFinite(weight) && weight > 0,
        message: 'Maximum weight must be greater than zero.',
      },
    },
    configurationVersion: { type: Number, default: 0 },
    configurations: [configurationSchema],
    configurationHistory: [{
      _id: false,
      configurationId: String,
      revision: Number,
      actor: String,
      changedAt: Date,
      after: configurationSchema,
    }],
  },
  { collection: 'carrier_rate_cards', timestamps: true },
)

carrierRateCardSchema.index({ code: 1 }, { unique: true })

export const CarrierRateCard = mongoose.model('CarrierRateCard', carrierRateCardSchema)
