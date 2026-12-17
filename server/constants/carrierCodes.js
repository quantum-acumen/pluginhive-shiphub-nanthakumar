import { carrierProfiles } from '../../carrier-mock/rateCards.js'

export const carrierServices = Object.freeze(Object.fromEntries(
  carrierProfiles.map(({ code, serviceName }) => [code, serviceName]),
))
export const carrierCodes = Object.keys(carrierServices)
