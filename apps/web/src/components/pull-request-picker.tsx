import { useEffect, useRef } from 'react'
import { Link } from '@tanstack/react-router'
import type { PullRequest, Review } from '@rook/core'
import { RefreshCwIcon, SearchIcon } from 'lucide-react'
import { Portrait } from './review-desk'
import { PullState } from './pull-state'
import { ErrorPanel } from './route-states'
import { Button } from './ui/button'
import { Skeleton } from './ui/skeleton'
import { Switch } from './ui/switch'
import { statusLabel } from '../lib/review'
import { shortSha } from '../lib/format'
import { cn } from '../lib/utils'

/** The newest known review of a pull request; `current` when it covers the head being offered. */
export interface PriorReview {
  review: Review
  current: boolean
}

interface PullRequestPickerProps {
  /** `undefined` while loading. */
  pulls: ReadonlyArray<PullRequest> | undefined
  /** Pull requests that pass the filters; the radios only ever show these. */
  shown: ReadonlyArray<PullRequest>
  error?: unknown
  fetching: boolean
  filter: string
  onFilterChange: (value: string) => void
  hideDrafts: boolean
  onHideDraftsChange: (value: boolean) => void
  selected: number | undefined
  onSelect: (number: number) => void
  onRefresh: () => void
  priorFor: (pull: PullRequest) => PriorReview | undefined
}

/**
 * A searchable, bounded list of open pull requests. Rows are native radios so arrow keys, Tab and
 * screen readers behave as a single choice; ArrowDown from the search box enters the list.
 */
export function PullRequestPicker({
  pulls,
  shown,
  error,
  fetching,
  filter,
  onFilterChange,
  hideDrafts,
  onHideDraftsChange,
  selected,
  onSelect,
  onRefresh,
  priorFor,
}: PullRequestPickerProps) {
  const list = useRef<HTMLDivElement>(null)
  const ready = pulls !== undefined

  // A selection deep in a long list must still be visible when the dialog opens or the list changes.
  useEffect(() => {
    list.current?.querySelector<HTMLElement>('input:checked')?.scrollIntoView({ block: 'nearest' })
  }, [selected, ready])

  const enterList = () =>
    (
      list.current?.querySelector<HTMLInputElement>('input:checked') ??
      list.current?.querySelector<HTMLInputElement>('input')
    )?.focus()

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card focus-within:border-ring">
      <div className="flex items-center gap-1 border-b border-border pr-1.5 pl-3">
        <SearchIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <input
          type="search"
          value={filter}
          onChange={(e) => onFilterChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              enterList()
            }
          }}
          aria-label="Filter pull requests"
          placeholder="Filter pull requests"
          autoComplete="off"
          spellCheck={false}
          className="h-10 min-w-0 flex-1 bg-transparent px-1.5 text-base outline-none placeholder:text-muted-foreground sm:text-[0.9rem]"
        />
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Refresh pull requests"
          onClick={onRefresh}
          disabled={fetching}
        >
          <RefreshCwIcon
            aria-hidden
            className={cn(fetching && 'animate-spin motion-reduce:animate-none')}
          />
        </Button>
      </div>
      <div className="flex items-center justify-between gap-3 border-b border-border bg-muted/50 px-3 py-1.5 text-[0.8rem] text-muted-foreground">
        <label className="flex items-center gap-2">
          <Switch
            size="sm"
            checked={hideDrafts}
            onCheckedChange={(v) => onHideDraftsChange(Boolean(v))}
          />
          Hide drafts
        </label>
        {pulls && (
          <span aria-live="polite">
            {shown.length === pulls.length
              ? `${pulls.length} open`
              : `${shown.length} of ${pulls.length}`}
          </span>
        )}
      </div>

      {error ? (
        <ErrorPanel error={error} onRetry={onRefresh} title="Could not load pull requests" />
      ) : !pulls ? (
        <div className="space-y-2 p-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      ) : shown.length === 0 ? (
        <p className="px-3 py-8 text-center text-[0.88rem] text-muted-foreground">
          {pulls.length === 0
            ? 'No open pull requests in this repository.'
            : 'No pull requests match.'}
        </p>
      ) : (
        <div
          ref={list}
          role="radiogroup"
          aria-label="Pull requests"
          className="max-h-[min(15rem,34dvh)] divide-y divide-border overflow-y-auto overscroll-contain"
        >
          {shown.map((p) => {
            const prior = priorFor(p)
            return (
              <label
                key={p.number}
                className="flex cursor-pointer items-start gap-3 px-3 py-3 transition-colors hover:bg-accent has-[:checked]:bg-accent-soft has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50 has-[:focus-visible]:ring-inset"
              >
                <input
                  type="radio"
                  name="pr"
                  value={p.number}
                  checked={selected === p.number}
                  onChange={() => onSelect(p.number)}
                  // Choosing the pull request that is already selected still closes the list.
                  onClick={() => selected === p.number && onSelect(p.number)}
                  className="peer sr-only"
                />
                <PullRequestLine pull={p} prior={prior} />
                <span
                  aria-hidden
                  className="mt-0.5 size-4 shrink-0 rounded-full border border-muted-foreground/60 bg-card peer-checked:border-[5px] peer-checked:border-primary"
                />
              </label>
            )
          })}
        </div>
      )}
    </div>
  )
}

function PullRequestLine({ pull: p, prior }: { pull: PullRequest; prior?: PriorReview }) {
  return (
    <>
      <PullState compact state={p.draft ? 'draft' : 'open'} className="mt-0.5" />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className="shrink-0 font-mono text-[0.78rem] text-muted-foreground">
            #{p.number}
          </span>
          <span className="line-clamp-2 min-w-0 flex-1 text-[0.9rem] font-medium [overflow-wrap:anywhere]">
            {p.title}
          </span>
          {p.draft && <Chip>Draft</Chip>}
          {p.fork && <Chip tone="warn">Fork</Chip>}
        </span>
        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.8rem] text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <Portrait authorId={p.authorId} name={p.author} className="size-4" />
            {p.author}
          </span>
          <span className="max-w-full truncate font-mono text-[0.76rem]">
            {p.head} → {p.base}
          </span>
          <span className="font-mono text-[0.76rem]">{shortSha(p.headSha)}</span>
          {prior && <PriorLink prior={prior} />}
        </span>
      </span>
    </>
  )
}

/**
 * The chosen pull request, collapsed from the list. Change reopens the list; Refresh reloads it
 * without leaving this view, so a moved head is noticed here.
 */
export function PullRequestSummary({
  pull,
  prior,
  fetching,
  onChange,
  onRefresh,
}: {
  pull: PullRequest
  prior?: PriorReview
  fetching: boolean
  onChange: () => void
  onRefresh: () => void
}) {
  return (
    <div className="flex flex-wrap items-start gap-3 rounded-lg border border-border bg-card px-3 py-3">
      <div className="flex min-w-0 flex-1 basis-60 items-start gap-2">
        <PullRequestLine pull={pull} prior={prior} />
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <Button
          variant="outline"
          className="h-9"
          aria-label="Change pull request"
          onClick={onChange}
        >
          Change
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-9"
          aria-label="Refresh pull requests"
          onClick={onRefresh}
          disabled={fetching}
        >
          <RefreshCwIcon
            aria-hidden
            className={cn(fetching && 'animate-spin motion-reduce:animate-none')}
          />
        </Button>
      </div>
    </div>
  )
}

function PriorLink({ prior }: { prior: PriorReview }) {
  const { review, current } = prior
  const status = statusLabel(review)
  return (
    <Link
      to="/reviews/$id"
      params={{ id: review.id }}
      search={{}}
      className="inline-flex items-center gap-1 font-medium text-primary underline-offset-2 hover:underline"
      aria-label={
        current
          ? `View review · ${status}`
          : `View earlier review at ${shortSha(review.pr.headSha)} · ${status}`
      }
      onClick={(e) => e.stopPropagation()}
    >
      {current ? status : `Earlier ${shortSha(review.pr.headSha)} · ${status}`} ↗
    </Link>
  )
}

function Chip({ children, tone }: { children: React.ReactNode; tone?: 'warn' }) {
  return (
    <span
      className={cn(
        'shrink-0 rounded-sm border border-border px-1.5 py-px text-[0.68rem] leading-snug text-muted-foreground',
        tone === 'warn' && 'border-warning/40 text-warning',
      )}
    >
      {children}
    </span>
  )
}
