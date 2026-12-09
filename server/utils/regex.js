
export const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const sellerIdPattern = uuidPattern;
export const sellerUuidPattern = uuidPattern;

export const legacyNumericSellerIdPattern = /^[1-9]\d*$/;

export const referenceIdPattern = uuidPattern;

export const legacyNumericIdPattern = /^[1-9]\d*$/;

export function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
};
