export const rateCurrencies = Object.freeze(Intl.supportedValuesOf('currency'))

export function currencyDecimals(currency) {
  return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits
}

export function isCurrencyAmount(value, currency, maximum = 1_000_000) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= maximum &&
    Number(value.toFixed(currencyDecimals(currency))) === value
}

export function toMinorUnits(value, currency) {
  return BigInt(Math.round(value * 10 ** currencyDecimals(currency)))
}

export function fromMinorUnits(value, currency) {
  return Number(value) / 10 ** currencyDecimals(currency)
}

export function roundRatio(numerator, denominator) {
  return (numerator + denominator / 2n) / denominator
}

export function sortRates(left, right) {
  return left.currency.localeCompare(right.currency) || left.price - right.price
}
