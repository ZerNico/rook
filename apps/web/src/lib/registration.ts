import { useEffect, useRef } from 'react'
import { errorMessage } from './api'
import { useFinishRegistration } from './queries'

/**
 * Finish GitHub's App manifest flow: exchange the one-time code once, then drop it from the
 * address bar with `clear` so a reload or a shared link can't replay it.
 */
export function useRegistrationReturn(
  search: { code?: string; state?: string },
  clear: () => void,
  onConnected: () => void,
) {
  const { code, state } = search
  const finish = useFinishRegistration()
  const started = useRef(false)
  const handlers = useRef({ clear, onConnected })
  useEffect(() => {
    handlers.current = { clear, onConnected }
  }, [clear, onConnected])
  useEffect(() => {
    if (!code || !state || started.current) {
      return
    }
    started.current = true
    handlers.current.clear()
    finish.mutate({ code, state }, { onSuccess: () => handlers.current.onConnected() })
  }, [code, state, finish])
  return {
    pending: finish.isPending,
    error: finish.isError ? errorMessage(finish.error) : undefined,
  }
}
