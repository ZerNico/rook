import { useEffect, useRef } from 'react'

export function isTypingTarget(target: EventTarget | null): boolean {
  if (target === null || !('tagName' in target) || typeof target.tagName !== 'string') {
    return false
  }
  if ('isContentEditable' in target && target.isContentEditable === true) {
    return true
  }
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

/**
 * Single-key and mod+key shortcuts. Plain keys are ignored while typing and while a modal
 * (dialog/popover in the top layer) is open, so they never fight text entry or focus traps.
 */
export function useHotkey(combo: string, handler: (e: KeyboardEvent) => void, enabled = true) {
  const ref = useRef(handler)
  useEffect(() => {
    ref.current = handler
  }, [handler])
  useEffect(() => {
    if (!enabled) {
      return
    }
    const wantMod = combo.startsWith('mod+')
    const key = wantMod ? combo.slice(4) : combo
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) {
        return
      }
      if (e.key.toLowerCase() !== key.toLowerCase()) {
        return
      }
      if (wantMod) {
        if (!(e.metaKey || e.ctrlKey) || e.altKey) {
          return
        }
      } else {
        if (e.metaKey || e.ctrlKey || e.altKey) {
          return
        }
        if (isTypingTarget(e.target)) {
          return
        }
        // UI SDK keeps a passive toast region open even with no notifications.
        if (
          document.querySelector(
            'dialog[open], [popover]:popover-open:not([data-slot="toast-region"])',
          )
        ) {
          return
        }
      }
      ref.current(e)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [combo, enabled])
}
