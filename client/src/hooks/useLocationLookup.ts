import { useEffect, useState } from 'react'
import { subscribeLocation } from '../api/locations'

export function useLocationLookup<T>(path: string | null, debounceMs = 250) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: unknown }>()
  useEffect(() => {
    if (!path) return
    let active = true
    let cancel: (() => void) | undefined
    const timer = window.setTimeout(() => {
      const subscription = subscribeLocation<T>(path)
      cancel = subscription.cancel
      subscription.promise.then((data) => {
        if (active) setResult({ path, data })
      }, (error: unknown) => {
        if (active) setResult({ path, error })
      })
    }, debounceMs)
    return () => {
      active = false
      window.clearTimeout(timer)
      cancel?.()
    }
  }, [path, debounceMs])
  return path && result?.path === path ? result : undefined
}
