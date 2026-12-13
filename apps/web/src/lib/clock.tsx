import { createContext, useContext, useEffect, useState } from 'react'
import type { ReactNode } from 'react'

type Clock = () => number
const ClockContext = createContext<Clock>(Date.now)

/** Lets the demo run on a virtual clock while production uses real time. */
export function ClockProvider({ clock, children }: { clock: Clock; children: ReactNode }) {
  return <ClockContext.Provider value={clock}>{children}</ClockContext.Provider>
}

export const useClock = () => useContext(ClockContext)

/** Re-renders every `intervalMs` while `active`, returning the current time. */
export function useNow(active: boolean, intervalMs = 1000): number {
  const clock = useClock()
  const [now, setNow] = useState(() => clock())
  useEffect(() => {
    if (!active) {
      return
    }
    const id = setInterval(() => setNow(clock()), intervalMs)
    return () => clearInterval(id)
  }, [active, intervalMs, clock])
  return now
}
