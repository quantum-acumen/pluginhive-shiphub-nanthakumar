import { request } from './request'

export interface LocationChoice { id: number; name: string }
export interface PostalLocation {
  stateId: number
  state: string
  cityId: number | null
  city: string | null
  locality: string | null
}
export interface PinResult { pincode: string; locations: PostalLocation[] }
export interface CityResult { cities: LocationChoice[]; hasMore: boolean }

const cache = new Map<string, { value: unknown; expires: number }>()
const pending = new Map<string, { promise: Promise<unknown>; controller: AbortController; readers: number }>()

export function subscribeLocation<T>(path: string) {
  const hit = cache.get(path)
  if (hit && hit.expires > Date.now()) return { promise: Promise.resolve(hit.value as T), cancel() {} }

  let entry = pending.get(path)
  if (!entry) {
    const controller = new AbortController()
    const promise = request<T>(path, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) {
        cache.delete(path)
        if (cache.size >= 128) cache.delete(cache.keys().next().value!)
        cache.set(path, { value, expires: Date.now() + 120_000 })
      }
      return value
    }).finally(() => {
      if (pending.get(path)?.controller === controller) pending.delete(path)
    })
    entry = { controller, promise, readers: 0 }
    pending.set(path, entry)
  }
  entry.readers++
  const subscription = entry
  return {
    promise: subscription.promise as Promise<T>,
    cancel() {
      if (--subscription.readers === 0 && pending.get(path) === subscription) {
        pending.delete(path)
        subscription.controller.abort()
      }
    },
  }
}
