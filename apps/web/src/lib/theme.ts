import { useSyncExternalStore } from 'react'

export type ThemePref = 'light' | 'dark' | 'system'
const KEY = 'rook:theme'

function read(): ThemePref {
  try {
    const v = localStorage.getItem(KEY)
    if (v === 'light' || v === 'dark') {
      return v
    }
  } catch {
    // storage blocked: system default
  }
  return 'system'
}

let pref: ThemePref = typeof window === 'undefined' ? 'system' : read()
const listeners = new Set<() => void>()

const systemDark = () =>
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches

export function resolveTheme(p: ThemePref = pref): 'light' | 'dark' {
  return p === 'system' ? (systemDark() ? 'dark' : 'light') : p
}

function apply() {
  document.documentElement.dataset.theme = resolveTheme()
}

export function setTheme(next: ThemePref) {
  pref = next
  try {
    if (next === 'system') {
      localStorage.removeItem(KEY)
    } else {
      localStorage.setItem(KEY, next)
    }
  } catch {
    // not persisted; still applies for this session
  }
  apply()
  for (const l of listeners) {
    l()
  }
}

if (typeof window !== 'undefined' && window.matchMedia) {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (pref === 'system') {
      apply()
    }
  })
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

const SERVER_PREF: ThemePref = 'system'

export const useThemePref = (): ThemePref =>
  useSyncExternalStore(
    subscribe,
    () => pref,
    () => SERVER_PREF,
  )

export function cycleTheme() {
  const order: Array<ThemePref> = ['system', 'light', 'dark']
  setTheme(order[(order.indexOf(pref) + 1) % order.length])
}
