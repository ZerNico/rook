import { useSyncExternalStore } from 'react'

const key = 'rook:landscape'
const subscribers = new Set<() => void>()
function initialVisibility() {
  try {
    return localStorage.getItem(key) !== 'hidden'
  } catch {
    return true
  }
}
let visible = initialVisibility()
function subscribe(notify: () => void) {
  subscribers.add(notify)
  return () => subscribers.delete(notify)
}

export function setLandscape(value: boolean) {
  visible = value
  try {
    if (value) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, 'hidden')
    }
  } catch {
    // The preference still works for this tab if storage is blocked.
  }
  for (const notify of subscribers) {
    notify()
  }
}

export function useLandscape() {
  return useSyncExternalStore(
    subscribe,
    () => visible,
    () => true,
  )
}
