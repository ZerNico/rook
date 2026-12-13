import { useEffect, useMemo, useReducer, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { ArrowLeftIcon, ArrowUpRightIcon, PauseIcon, PlayIcon, RotateCcwIcon } from 'lucide-react'
import { Wordmark } from '../components/brand'
import { ReviewDesk, DESK_QUERY } from '../components/review-desk'
import { useHotkey } from '../lib/hotkeys'
import { ReviewList, filterReviews } from '../components/review-list'
import type { ReviewFilter } from '../components/review-list'
import { ReviewWorkspace, defaultTab } from '../components/review-workspace'
import type { WorkspaceTab } from '../components/review-workspace'
import { ThemeButton } from '../components/theme-button'
import { Button } from '../components/ui/button'
import { ClockProvider, useNow } from '../lib/clock'
import { useMediaQuery } from '../lib/media'
import { isActive } from '../lib/review'
import { cn } from '../lib/utils'
import { createDemoEngine } from './engine'
import type { DemoEngine, Speed } from './engine'
import { SCENARIOS, buildDemoPublication } from './fixtures'
import type { ScenarioId } from './fixtures'

/** A browser-only inbox and detail view. No API connection or real PR links. */
export function DemoApp({ autostart }: { autostart?: ScenarioId } = {}) {
  const [engine] = useState(() => {
    const created = createDemoEngine()
    if (autostart) {
      created.start(autostart)
    }
    return created
  })
  const [, bump] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    const off = engine.subscribe(bump)
    const timer = setInterval(() => engine.tick(), 100)
    document.title = 'Demo · Rook'
    return () => {
      off()
      clearInterval(timer)
      document.title = 'Rook'
    }
  }, [engine])
  return (
    <ClockProvider clock={engine.now}>
      <DemoShell engine={engine} />
    </ClockProvider>
  )
}

function DemoShell({ engine }: { engine: DemoEngine }) {
  const wide = useMediaQuery('(min-width: 1280px)')
  const reviews = engine.getReviews()
  const [selectedId, setSelectedId] = useState<string | undefined>(
    () => reviews.find((r) => isActive(r.phase))?.id,
  )
  const [tab, setTab] = useState<WorkspaceTab>()
  const [focus, setFocus] = useState<{ path: string; line: number; nonce: number }>()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<ReviewFilter>('all')
  const active = reviews.some((r) => isActive(r.phase))
  const now = useNow(active, 500)
  const desktop = useMediaQuery(DESK_QUERY)
  const [focused, setFocused] = useState(false)
  const shown = filterReviews(reviews, query, filter)
  const selected = reviews.find((r) => r.id === selectedId) ?? (desktop ? shown[0] : undefined)
  const solo = Boolean(selected) && (focused || !desktop)
  const publication = useMemo(
    () => (selected ? buildDemoPublication(selected) : undefined),
    [selected],
  )
  const open = (id?: string) => {
    setSelectedId(id)
    if (!id) {
      setFocused(false)
    }
    setTab(undefined)
    setFocus(undefined)
  }
  const start = (id: ScenarioId) => {
    setFilter('all')
    setQuery('')
    engine.setPaused(false)
    open(engine.start(id))
  }
  const move = (dir: number) => {
    const index = selected ? shown.indexOf(selected) : -1
    const next = shown[index + dir]
    if (next) {
      open(next.id)
    }
  }
  useHotkey('j', () => move(1))
  useHotkey('k', () => move(-1))
  useHotkey('z', () => setFocused(!focused), desktop && !!selected)
  useHotkey('Escape', () => setFocused(false), focused)
  const list = (
    <ReviewList
      reviews={reviews}
      selectedId={selected?.id}
      now={now}
      query={query}
      onQueryChange={(q) => {
        setQuery(q)
        open()
      }}
      filter={filter}
      onFilterChange={(f) => {
        setFilter(f)
        open()
      }}
      renderItem={(review, content, state) => (
        <button
          type="button"
          className={state.className}
          aria-current={state.selected ? 'page' : undefined}
          onClick={() => open(review.id)}
        >
          {content}
        </button>
      )}
    />
  )
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background">
      <header className="shrink-0 border-b border-hair bg-sidebar">
        <div className="rook-width flex min-h-14 flex-wrap items-center gap-x-4 gap-y-1 py-2 sm:min-h-16">
          <button
            type="button"
            className="flex items-center gap-2.5 rounded focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => open()}
            aria-label="Demo inbox"
          >
            <Wordmark className="text-[1.2rem]" />
            <span className="rounded bg-accent-soft px-1.5 py-0.5 text-xs font-medium text-primary">
              Demo
            </span>
          </button>
          <div className="ml-auto flex items-center gap-3 lg:order-last">
            <ThemeButton />
            <Link
              to="/"
              className="inline-flex items-center gap-1 text-sm font-medium hover:text-primary"
            >
              Exit demo <ArrowUpRightIcon className="size-4" aria-hidden />
            </Link>
          </div>
          <div className="flex w-full items-center gap-1 overflow-x-auto lg:w-auto lg:gap-2">
            {Object.values(SCENARIOS).map((s) => (
              <Button
                variant="ghost"
                size="sm"
                className="px-1.5 text-[0.8rem] sm:px-2.5 sm:text-sm"
                key={s.id}
                onClick={() => start(s.id)}
                title={s.blurb}
              >
                <PlayIcon className="size-3 text-primary" aria-hidden />
                {s.label}
              </Button>
            ))}
          </div>
        </div>
        <div className="rook-width flex min-h-8 items-center justify-between gap-2 border-t border-hair bg-well text-xs text-muted-foreground">
          <span className="truncate">Simulated in your browser. Nothing is posted to GitHub.</span>
          {active && (
            <Controls
              engine={engine}
              reset={() => {
                engine.reset()
                open()
              }}
            />
          )}
        </div>
      </header>
      <main className="min-h-0 flex-1">
        <ReviewDesk count={reviews.length} focused={solo} list={solo ? null : list}>
          {selected && (
            <ReviewWorkspace
              key={selected.id}
              review={{ ...selected, pr: { ...selected.pr, url: '' } }}
              now={now}
              publication={{ data: publication, isLoading: false }}
              tab={tab ?? defaultTab(selected, wide)}
              onTabChange={(next) => {
                setFocus(undefined)
                setTab(next)
              }}
              diffFocus={focus}
              onViewInDiff={(path, line) => {
                setFocus({ path, line, nonce: Date.now() })
                setTab('diff')
              }}
              actions={{
                cancel: () => engine.cancel(selected.id),
                retry: () => {
                  const id = engine.retry(selected.id)
                  if (id) {
                    engine.setPaused(false)
                    open(id)
                  }
                },
                cancelling: false,
                retrying: false,
              }}
              focused={focused}
              onToggleFocus={desktop ? () => setFocused(!focused) : undefined}
              leading={
                solo && (
                  <button
                    type="button"
                    aria-label="Back to demo reviews"
                    className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-sm text-sm font-medium hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => open()}
                  >
                    <ArrowLeftIcon className="size-4" aria-hidden />
                    <span className="hidden sm:inline">Reviews</span>
                  </button>
                )
              }
            />
          )}
        </ReviewDesk>
      </main>
    </div>
  )
}

const SPEEDS: Array<Speed> = [1, 4, 10]
function Controls({ engine, reset }: { engine: DemoEngine; reset: () => void }) {
  const paused = engine.isPaused()
  return (
    <div className="flex items-center gap-1.5">
      <div role="group" aria-label="Simulation speed" className="flex rounded-md bg-muted p-0.5">
        {SPEEDS.map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={engine.getSpeed() === s}
            onClick={() => engine.setSpeed(s)}
            className={cn(
              'tnum h-7 rounded-sm px-2.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring',
              engine.getSpeed() === s && 'bg-background font-medium text-foreground shadow-xs',
            )}
          >
            {s}×
          </button>
        ))}
      </div>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => engine.setPaused(!paused)}
        aria-pressed={paused}
      >
        {paused ? <PlayIcon data-icon="inline-start" /> : <PauseIcon data-icon="inline-start" />}
        {paused ? 'Resume' : 'Pause'}
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label="Reset demo" onClick={reset}>
        <RotateCcwIcon aria-hidden />
      </Button>
    </div>
  )
}
