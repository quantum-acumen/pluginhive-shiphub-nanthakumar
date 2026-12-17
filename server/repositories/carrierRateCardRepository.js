import { CarrierRateCard } from '../models/CarrierRateCard.js'

export function createCarrierRateCardRepository(model = CarrierRateCard) {
  return {
    get(code) {
      return model.findOne({ code }).select('-configurationHistory').lean()
    },
    getForCodes(codes) {
      return model.find({ code: { $in: codes }, 'configurations.0': { $exists: true } })
        .select('code configurations').lean()
    },
    async ensure(profile) {
      try {
        await model.updateOne({ code: profile.code }, { $setOnInsert: profile }, { upsert: true, runValidators: true })
      } catch (error) {
        if (error.code !== 11000) throw error
      }
    },
    async commit(code, version, configuration, index, history) {
      const changes = {
        $inc: { configurationVersion: 1 },
        $push: { configurationHistory: history },
      }
      if (index === -1) changes.$push.configurations = configuration
      else changes.$set = { [`configurations.${index}`]: configuration }
      const { modifiedCount } = await model.updateOne({
        code,
        ...(version === undefined ? { configurationVersion: { $exists: false } } : { configurationVersion: version }),
      }, changes, { runValidators: true })
      return modifiedCount === 1
    },
    async history(code, configurationId, offset, limit) {
      const [result] = await model.aggregate([
        { $match: { code, 'configurations.id': configurationId } },
        { $project: {
          data: { $slice: [{ $reverseArray: { $filter: {
            input: { $ifNull: ['$configurationHistory', []] },
            as: 'entry', cond: { $eq: ['$$entry.configurationId', configurationId] },
          } } }, offset, limit] },
        } },
      ])
      return result?.data
    },
  }
}
