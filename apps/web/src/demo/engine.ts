import type { Activity, Review } from '@rook/core'
import { SCENARIOS, seedReviews } from './fixtures'
import type { ScenarioId } from './fixtures'
import { isActive } from '../lib/review'

/**
 * In-memory review simulator for /demo. It advances scripted runs on a virtual clock, so
 * speed changes and pausing work, and it never performs any I/O.
 */
interface Run {
  scenario: ScenarioId
  startedAt: number
  next: number
}

export type Speed = 1 | 4 | 10

export interface DemoEngine {
  readonly now: () => number
  readonly getReviews: () => Array<Review>
  readonly subscribe: (listener: () => void) => () => void
  readonly start: (scenario: ScenarioId) => string
  readonly cancel: (id: string) => void
  readonly retry: (id: string) => string | undefined
  readonly reset: () => void
  readonly setSpeed: (speed: Speed) => void
  readonly getSpeed: () => Speed
  readonly setPaused: (paused: boolean) => void
  readonly isPaused: () => boolean
  /** Apply every step due at `now` (defaults to the virtual clock). Called by the UI timer. */
  readonly tick: (now?: number) => void
}

let serial = 0

function finish(r: Review, scenario: ScenarioId, at: number): Review {
  const { outcome } = SCENARIOS[scenario]
  return {
    ...r,
    phase: outcome.phase,
    error: outcome.error,
    result: outcome.result,
    updatedAt: new Date(at).toISOString(),
  }
}

export function createDemoEngine(realNow: () => number = Date.now): DemoEngine {
  let vBase = realNow()
  let rBase = vBase
  let speed: Speed = 1
  let paused = false
  let reviews: Array<Review> = []
  let runs = new Map<string, Run>()
  const listeners = new Set<() => void>()

  const now = () => (paused ? vBase : vBase + (realNow() - rBase) * speed)
  const rebase = () => {
    vBase = now()
    rBase = realNow()
  }
  const emit = () => {
    for (const l of listeners) {
      l()
    }
  }

  const seed = () => {
    const at = now()
    reviews = seedReviews(at).map((s) => s.review)
    runs = new Map()
  }
  seed()

  const update = (id: string, fn: (r: Review) => Review) => {
    reviews = reviews.map((r) => (r.id === id ? fn(r) : r))
  }

  const create = (scenario: ScenarioId): string => {
    const sc = SCENARIOS[scenario]
    const id = `demo-run-${++serial}`
    const t = now()
    // Each new run gets a unique PR number so the list stays readable.
    const review: Review = {
      id,
      repo: sc.repo,
      pr: { ...sc.pr, number: sc.pr.number + serial * 3 },
      phase: 'queued',
      createdAt: new Date(t).toISOString(),
      updatedAt: new Date(t).toISOString(),
      preview: true,
      model: 'gpt-4.1-mini',
      activity: [],
      diff: sc.diff,
      policy: sc.policy,
    }
    reviews = [review, ...reviews]
    runs.set(id, { scenario, startedAt: t, next: 0 })
    return id
  }

  const engine: DemoEngine = {
    now,
    getReviews: () => reviews,
    subscribe(l) {
      listeners.add(l)
      return () => {
        listeners.delete(l)
      }
    },
    start(scenario) {
      const id = create(scenario)
      engine.tick()
      emit()
      return id
    },
    cancel(id) {
      const run = runs.get(id)
      const target = reviews.find((r) => r.id === id)
      if (!run || !target || !isActive(target.phase)) {
        return
      }
      runs.delete(id)
      const at = now()
      update(id, (r) => ({
        ...r,
        phase: 'cancelled',
        updatedAt: new Date(at).toISOString(),
        activity: [
          ...r.activity,
          {
            id: r.activity.length + 1,
            at: new Date(at).toISOString(),
            phase: 'cancelled',
            message: 'Cancelled by you',
          },
        ],
      }))
      emit()
    },
    retry(id) {
      const original = reviews.find((r) => r.id === id)
      if (!original) {
        return undefined
      }
      // Re-run the same scenario (matched by title), or fall back to the regression case.
      const scenario =
        Object.values(SCENARIOS).find((s) => s.pr.title === original.pr.title)?.id ?? 'regression'
      return engine.start(scenario)
    },
    reset() {
      seed()
      emit()
    },
    setSpeed(next) {
      rebase()
      speed = next
      emit()
    },
    getSpeed: () => speed,
    setPaused(next) {
      if (next === paused) {
        return
      }
      if (next) {
        rebase()
        paused = true
      } else {
        paused = false
        rBase = realNow()
      }
      emit()
    },
    isPaused: () => paused,
    tick(at = now()) {
      let changed = false
      for (const [id, run] of runs) {
        const steps = SCENARIOS[run.scenario].steps
        while (run.next < steps.length && run.startedAt + steps[run.next].at <= at) {
          const step = steps[run.next]
          const stamp = run.startedAt + step.at
          const isLast = run.next === steps.length - 1
          update(id, (r) => {
            const activity: Activity = {
              id: r.activity.length + 1,
              at: new Date(stamp).toISOString(),
              phase: step.phase,
              message: step.message,
              tool: step.tool,
              path: step.path,
              completed: step.completed,
              total: step.total,
            }
            const next: Review = {
              ...r,
              phase: step.phase,
              updatedAt: new Date(stamp).toISOString(),
              activity: [...r.activity, activity],
            }
            return isLast ? finish(next, run.scenario, stamp) : next
          })
          run.next += 1
          changed = true
          if (isLast) {
            runs.delete(id)
          }
        }
      }
      if (changed) {
        emit()
      }
    },
  }
  return engine
}
