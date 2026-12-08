
export const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export  function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
