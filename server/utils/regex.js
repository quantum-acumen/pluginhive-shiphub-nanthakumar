
export const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const sellerIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const sellerUuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const legacyNumericSellerIdPattern = /^[1-9]\d*$/;

export const referenceIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const legacyNumericIdPattern = /^[1-9]\d*$/;

// export const legacyNumericSellerIdPattern = /^[1-9]\d*$/;

export function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
};
