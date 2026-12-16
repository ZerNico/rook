import { useCallback, useEffect, useRef } from 'react'

/**
 * Run `onReturn` once after the user leaves this tab (for example to GitHub in a new tab) and
 * comes back. Arm it right before leaving. Focus and visibility events that arrive together are
 * merged, and nothing re-arms it, so it can never loop.
 */
export function useOnReturn(onReturn: () => void, delayMs = 300) {
  const callback = useRef(onReturn)
  const armed = useRef(false)
  const left = useRef(false)
  useEffect(() => {
    callback.current = onReturn
  }, [onReturn])
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const away = () => {
      if (armed.current) {
        left.current = true
      }
    }
    const back = () => {
      if (!armed.current || !left.current || document.visibilityState === 'hidden') {
        return
      }
      armed.current = false
      left.current = false
      clearTimeout(timer)
      timer = setTimeout(() => callback.current(), delayMs)
    }
    const visibility = () => (document.visibilityState === 'hidden' ? away() : back())
    window.addEventListener('blur', away)
    window.addEventListener('focus', back)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('blur', away)
      window.removeEventListener('focus', back)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [delayMs])
  return useCallback(() => {
    armed.current = true
    left.current = false
  }, [])
}
