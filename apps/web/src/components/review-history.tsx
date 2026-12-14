import { useMemo, useState } from 'react'
import type { KeyboardEvent, MouseEvent } from 'react'
import { Link } from '@tanstack/react-router'
import type { Review } from '@rook/core'
import {
  CheckIcon,
  GitCommitHorizontalIcon,
  HistoryIcon,
  LockIcon,
  SendIcon,
  TriangleAlertIcon,
} from 'lucide-react'
import { Button } from './ui/button'
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from './ui/popover'
import { OutcomeGlyph } from './status'
import { fullTime, plural, relativeTime, shortSha } from '../lib/format'
import { PHASE_LABEL, POSTING_LABEL, postingState } from '../lib/review'
import type { PostingState } from '../lib/review'
import { historyRevisions, seriesModel } from '../lib/series'
import type { ReviewHistory as History } from '../lib/series'
import { cn } from '../lib/utils'

const POSTING_TITLE: Record<PostingState, string> = {
  private: 'Private. Nothing was posted to GitHub.',
  posted: 'Posted to GitHub',
  check: 'The review finished, but posting to GitHub failed or couldn’t be confirmed.',
  pending: 'Not posted yet. Automatic reviews may show their progress on GitHub.',
  none: 'This run posted no findings. Its progress status may still show on GitHub.',
}

/** Whether the open review shows the whole series or only the pass being viewed. */
export type ReviewScope = 'whole' | 'pass'

const SCOPES: Array<{ value: ReviewScope; label: string }> = [
  { value: 'whole', label: 'Whole review' },
  { value: 'pass', label: 'This pass' },
]

const MOVES: Record<string, 1 | -1> = { ArrowDown: 1, ArrowUp: -1 }

/** Arrow keys, Home and End move between runs; Tab and Enter keep working as on any links. */
function moveFocus(e: KeyboardEvent<HTMLUListElement>) {
  const step = MOVES[e.key]
  if (step === undefined && e.key !== 'Home' && e.key !== 'End') {
    return
  }
  const links = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('a[href]'))
  const path = e.nativeEvent.composedPath()
  const here = links.findIndex((link) => path.includes(link))
  const target =
    e.key === 'Home'
      ? 0
      : e.key === 'End'
        ? links.length - 1
        : Math.min(links.length - 1, Math.max(0, here + (step ?? 0)))
  e.preventDefault()
  links[target]?.focus()
}

type Search = { q?: string; f?: 'active' | 'attention' }

/**
 * Every recorded run of the open pull request, grouped by the commit it reviewed: the one place
 * older retries, earlier pushes, continuations and failures live now that the inbox shows one row
 * per pull request. Opening a run is plain navigation. It starts nothing and changes nothing on
 * GitHub. When the caller passes `onScopeChange`, the popover also holds the choice between the
 * whole review and the open pass, so the page needs no permanent control for it.
 */
export function ReviewHistory({
  history,
  currentId,
  search,
  now,
  scope,
  onScopeChange,
}: {
  history: History
  currentId: string
  search: Search
  now: number
  scope?: ReviewScope
  onScopeChange?: (scope: ReviewScope) => void
}) {
  const [open, setOpen] = useState(false)
  const { records } = history
  const revisions = useMemo(() => historyRevisions(records), [records])
  // A pull request with one run has no history to pick from, unless the scope lives here.
  if (records.length < 2 && !onScopeChange) {
    return null
  }
  const close = (e: MouseEvent) => {
    // A modified click opens a new tab; leave the picker where it is.
    if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
      setOpen(false)
    }
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size="icon"
            // The visible button is 32px; the pseudo-element extends the touch target to 44px.
            className="relative text-muted-foreground after:absolute after:-inset-1.5 after:content-['']"
          />
        }
        aria-label="Review history"
        title="Review history"
      >
        <HistoryIcon aria-hidden />
      </PopoverTrigger>
      <PopoverContent
        initialFocus="[aria-current='page']"
        className="w-[min(25rem,calc(100vw-1.5rem))]"
      >
        <div className="shrink-0 border-b border-border px-3.5 py-3">
          <PopoverTitle>Review history</PopoverTitle>
          <PopoverDescription className="mt-1">
            {plural(records.length, 'run')} of this pull request. Opening one doesn’t start or
            change anything.
          </PopoverDescription>
        </div>
        {onScopeChange && (
          <ScopeChoice
            scope={scope}
            onChoose={(next) => {
              onScopeChange(next)
              setOpen(false)
            }}
          />
        )}
        <ul
          aria-label="Revisions of this pull request"
          onKeyDown={moveFocus}
          className="m-0 min-h-0 flex-1 list-none overflow-y-auto overscroll-contain p-1"
        >
          {revisions.map((revision) => (
            <li key={revision.headSha} data-revision={revision.headSha}>
              <div className="flex items-center justify-between gap-2 px-2.5 pt-2 pb-0.5 text-[0.74rem] text-muted-foreground">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <GitCommitHorizontalIcon aria-hidden className="size-3.5 shrink-0" />
                  <span className="sr-only">Revision</span>
                  <span className="font-mono text-foreground" title={revision.headSha}>
                    {shortSha(revision.headSha)}
                  </span>
                </span>
                <span className="shrink-0 tnum">{plural(revision.count, 'run')}</span>
              </div>
              <ul
                aria-label={`Runs of revision ${shortSha(revision.headSha)}`}
                className="m-0 list-none p-0"
              >
                {revision.attempts.map(({ review, passes }) => (
                  <li key={review.id} data-history-id={review.id}>
                    <RunLink
                      review={review}
                      current={review.id === currentId}
                      latest={review.id === history.latestId}
                      search={search}
                      now={now}
                      onClick={close}
                    />
                    {passes.length > 0 && (
                      <ul
                        aria-label="Earlier passes of this series"
                        className="m-0 mt-px mb-0.5 ml-[1.35rem] list-none border-l border-border p-0 pl-1"
                      >
                        {passes.map((pass) => (
                          <li key={pass.id} data-history-id={pass.id}>
                            <RunLink
                              nested
                              review={pass}
                              current={pass.id === currentId}
                              latest={pass.id === history.latestId}
                              search={search}
                              now={now}
                              onClick={close}
                            />
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
        {history.maybeOlder && (
          <p className="m-0 shrink-0 border-t border-border px-3.5 py-2.5 text-[0.78rem] leading-snug text-muted-foreground">
            This shows the runs Rook has loaded so far. Older runs of this pull request may not be
            included.
          </p>
        )}
      </PopoverContent>
    </Popover>
  )
}

/** A compact two-way switch. Choosing a side applies it and closes the popover. */
function ScopeChoice({
  scope,
  onChoose,
}: {
  scope: ReviewScope | undefined
  onChoose: (scope: ReviewScope) => void
}) {
  return (
    <div
      role="group"
      aria-label="Review scope"
      className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border px-3.5 py-2.5"
    >
      <span aria-hidden className="text-[0.78rem] font-medium text-muted-foreground">
        Review scope
      </span>
      <div className="inline-flex rounded-lg bg-well p-0.5">
        {SCOPES.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            aria-pressed={scope === value}
            onClick={() => onChoose(value)}
            className="min-h-8 rounded-md px-3 text-[0.82rem] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-xs aria-pressed:ring-1 aria-pressed:ring-border"
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  )
}

function RunLink({
  review: r,
  current,
  latest,
  nested = false,
  search,
  now,
  onClick,
}: {
  review: Review
  current: boolean
  latest: boolean
  nested?: boolean
  search: Search
  now: number
  onClick: (e: MouseEvent) => void
}) {
  const posting = postingState(r)
  const PostingIcon =
    posting === 'private' ? LockIcon : posting === 'check' ? TriangleAlertIcon : SendIcon
  const series = seriesModel(r)
  return (
    <Link
      to="/reviews/$id"
      params={{ id: r.id }}
      search={search}
      onClick={onClick}
      aria-current={current ? 'page' : undefined}
      className={cn(
        'flex w-full min-w-0 items-start gap-2 rounded-md text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
        nested ? 'px-2 py-1.5' : 'px-2.5 py-2',
        current && 'bg-accent-soft',
      )}
    >
      <OutcomeGlyph phase={r.phase} className={cn('mt-0.5', nested && 'size-3.5')} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline justify-between gap-2">
          <span
            className={cn(
              'min-w-0 truncate font-medium text-foreground',
              nested ? 'text-[0.82rem]' : 'text-[0.87rem]',
            )}
          >
            {PHASE_LABEL[r.phase]}
            {series && (
              <span className="font-normal text-muted-foreground tnum"> · Pass {series.pass}</span>
            )}
          </span>
          <time
            dateTime={r.createdAt}
            title={`Started ${fullTime(r.createdAt)}`}
            className="shrink-0 text-[0.76rem] text-muted-foreground tnum"
          >
            {relativeTime(r.createdAt, now)}
          </time>
        </span>
        <span className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[0.76rem] text-muted-foreground">
          <span
            title={POSTING_TITLE[posting]}
            className={cn(
              'inline-flex items-center gap-1',
              posting === 'check' && 'text-warning',
              posting === 'posted' && 'text-primary',
            )}
          >
            <PostingIcon aria-hidden className="size-3" />
            {POSTING_LABEL[posting]}
          </span>
          {series && (
            <span className="tnum" title="Files reviewed so far in this series">
              {series.files} files
            </span>
          )}
          {latest && <span className="font-medium text-foreground">Latest</span>}
          {current && <span className="sr-only">Currently open</span>}
          {r.error && (
            <span className="basis-full truncate" title={r.error}>
              {r.error}
            </span>
          )}
        </span>
      </span>
      {current && <CheckIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />}
    </Link>
  )
}
