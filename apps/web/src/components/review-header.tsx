import { useState } from 'react'
import type { ReactNode } from 'react'
import { hasCompleteCoverage } from '@rook/core'
import {
  AlertCircleIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  LockIcon,
  Maximize2Icon,
  Minimize2Icon,
  PauseIcon,
  RotateCcwIcon,
  SquareIcon,
} from 'lucide-react'
import { Button } from './ui/button'
import { Popover, PopoverTrigger, PopoverTitle, PopoverContent } from './ui/popover'
import { ConfirmDialog } from './confirm-dialog'
import { Portrait } from './review-desk'
import { PullState } from './pull-state'
import { OutcomeGlyph } from './status'
import { formatCount, formatDuration, plural, shortSha } from '../lib/format'
import {
  activityNotice,
  countLabel,
  isActive,
  NOTICE_LABEL,
  progressCount,
  statusLabel,
} from '../lib/review'
import { cn } from '../lib/utils'
import type { DiffFile } from '../lib/diff'
import type { ReviewWorkspaceProps } from './review-workspace'

interface HeaderProps extends Pick<
  ReviewWorkspaceProps,
  | 'review'
  | 'pullStatus'
  | 'badge'
  | 'authorId'
  | 'leading'
  | 'history'
  | 'repositoryLink'
  | 'focused'
  | 'onToggleFocus'
  | 'actions'
  | 'tab'
  | 'onTabChange'
> {
  files: Array<DiffFile>
  elapsedMs: number
  publishing: boolean
  wholeSeries: boolean
  totalLines?: number
  canPreview: boolean
  compact: boolean
}

const size = 'h-9 @max-md/detail:h-10'

export function ReviewHeader({
  review: r,
  files,
  pullStatus: live,
  badge = live,
  authorId,
  elapsedMs,
  publishing,
  wholeSeries,
  canPreview,
  compact,
  leading,
  history,
  focused,
  onToggleFocus,
  repositoryLink,
  actions,
  tab,
  onTabChange,
  totalLines,
}: HeaderProps) {
  const [confirm, setConfirm] = useState(false)
  const [more, setMore] = useState(false)
  const active = isActive(r.phase)
  const url = /^https:\/\//i.test(r.pr.url) ? r.pr.url : undefined
  const stopped = badge?.state === 'merged' || badge?.state === 'closed'
  const moved = live?.state === 'open' && live.headSha !== r.pr.headSha
  const eligible =
    canPreview &&
    r.preview &&
    r.phase === 'completed' &&
    r.result &&
    hasCompleteCoverage(r.result) &&
    !r.error &&
    !r.pr.fork &&
    !r.pr.draft &&
    (!badge || badge.state === 'open') &&
    (!live || (live.state === 'open' && !moved && live.baseSha === r.pr.baseSha))
  const count = progressCount(r)
  const notice = activityNotice(r)
  const additions = files.reduce((n, f) => n + f.additions, 0)
  const deletions = files.reduce((n, f) => n + f.deletions, 0)
  const label = r.series ? 'Start over' : r.phase === 'failed' ? 'Retry review' : 'Re-run'
  const rerun = () => {
    setMore(false)
    setConfirm(true)
  }
  const again = r.phase === 'failed' && !stopped && !moved
  const summary = wholeSeries && r.series ? r.series : undefined
  const coverage = summary
    ? `${formatCount(summary.completedFiles)} of ${formatCount(summary.totalFiles)} files · ${formatCount(summary.reviewedLines)}${totalLines === undefined ? '' : ` of ${formatCount(totalLines)}`} lines reviewed across ${summary.pass} passes`
    : undefined
  let primary: ReactNode
  if (publishing) {
    primary = null
  } else if (active) {
    primary = (
      <Button
        variant="outline"
        size="sm"
        className={size}
        onClick={actions.cancel}
        disabled={actions.cancelling}
      >
        <SquareIcon data-icon="inline-start" />
        Cancel
      </Button>
    )
  } else if ((stopped || !r.preview || moved) && url) {
    primary = (
      <Button
        variant="outline"
        size="sm"
        className={size}
        render={<a href={url} target="_blank" rel="noreferrer noopener" />}
      >
        <span className="@max-sm/detail:sr-only">View on </span>GitHub
        <ExternalLinkIcon data-icon="inline-end" />
      </Button>
    )
  } else if (again) {
    primary = (
      <Button size="sm" className={size} onClick={rerun} disabled={actions.retrying}>
        Retry review
      </Button>
    )
  } else if (eligible && tab !== 'github') {
    primary = (
      <Button
        size="sm"
        className={size}
        onClick={() => onTabChange('github')}
        aria-label="Preview & publish"
      >
        <span className="@max-sm/detail:hidden">Preview &amp; publish</span>
        <span className="hidden @max-sm/detail:inline">Publish…</span>
      </Button>
    )
  }
  const toggle = onToggleFocus && (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={focused ? 'Exit focus mode' : 'Focus mode'}
      title={focused ? 'Exit focus mode' : 'Focus mode'}
      aria-pressed={Boolean(focused)}
      onClick={onToggleFocus}
      className="size-9 shrink-0 text-muted-foreground @max-md/detail:size-10"
    >
      {focused ? <Minimize2Icon /> : <Maximize2Icon />}
    </Button>
  )
  const menu = (
    <Popover open={more} onOpenChange={setMore}>
      <PopoverTrigger
        render={<Button variant="ghost" size="icon-sm" />}
        aria-label="Review options"
        title="Review options"
        className="size-9 shrink-0 text-muted-foreground @max-md/detail:size-10"
      >
        <EllipsisIcon />
      </PopoverTrigger>
      <PopoverContent align="end" className="max-w-[calc(100vw-2rem)] p-1.5">
        <div className="px-2.5 py-2">
          <PopoverTitle className="truncate">
            {r.repo} #{r.pr.number}
          </PopoverTitle>
          <p className="mt-1 break-all font-mono text-xs text-muted-foreground">
            {r.pr.head} → {r.pr.base} · {shortSha(r.pr.headSha)}
          </p>
          <p className="mt-1 break-all text-xs text-muted-foreground">
            {r.model} · {formatDuration(elapsedMs)}
            {r.series ? ' this pass' : ''}
          </p>
          {coverage && <p className="mt-1 text-xs text-muted-foreground">{coverage}</p>}
        </div>
        {compact && primary && <div className="flex p-1">{primary}</div>}
        {url && (
          <Button
            variant="ghost"
            render={<a href={url} target="_blank" rel="noopener noreferrer" />}
            className="h-10 w-full justify-start"
          >
            <ExternalLinkIcon />
            Open pull request on GitHub
          </Button>
        )}
        {!active && !publishing && !again && (
          <Button
            variant="ghost"
            className="h-10 w-full justify-start"
            onClick={rerun}
            disabled={actions.retrying || actions.continuing}
          >
            <RotateCcwIcon />
            {label}
          </Button>
        )}
      </PopoverContent>
    </Popover>
  )
  return (
    <header
      data-review-header=""
      data-compact={compact}
      className="shrink-0 px-4 pt-2 @lg/detail:px-6 @lg/detail:pt-3"
    >
      <div className="flex min-w-0 items-center gap-1.5 text-[.85rem] text-muted-foreground">
        {leading}
        <PullState
          state={badge?.state ?? (r.pr.draft ? 'draft' : undefined)}
          className="motion-safe:transition-colors"
          compact
          mergeable={badge?.mergeable}
        />
        {repositoryLink ?? (
          <span className="min-w-0 truncate font-medium text-foreground" title={r.repo}>
            {r.repo}
          </span>
        )}
        <span className="shrink-0 font-mono text-xs">#{r.pr.number}</span>
        {r.preview && !publishing && (
          <span className="inline-flex shrink-0 items-center gap-1 text-xs" title="Private review">
            <LockIcon aria-hidden className="size-3.5" />
            <span className="@max-xl/detail:sr-only">Private</span>
          </span>
        )}
        {r.paused && (
          <span
            className="inline-flex shrink-0 items-center gap-1 text-xs"
            title="Automatic reviews are paused"
          >
            <PauseIcon aria-hidden className="size-3.5" />
            <span className="@max-xl/detail:sr-only">Paused</span>
          </span>
        )}
        {r.pr.fork && <span className="text-xs text-warning">Fork</span>}
        <span
          aria-hidden
          className={cn(
            'hidden min-w-0 flex-1 truncate motion-safe:transition-opacity motion-safe:duration-200 @lg/detail:block',
            compact ? 'opacity-100 delay-75' : 'opacity-0',
          )}
        >
          · {r.pr.title}
        </span>
        <div className="-mr-2 ml-auto flex shrink-0 items-center gap-0.5">
          {history}
          {toggle}
          {menu}
        </div>
      </div>
      <div
        data-review-summary=""
        className={cn(
          'grid motion-safe:transition-[grid-template-rows,opacity] motion-safe:duration-200 motion-safe:ease-out',
          compact ? 'grid-rows-[0fr] opacity-0' : 'grid-rows-[1fr] opacity-100',
        )}
      >
        <div className="min-h-0 overflow-hidden">
          <h1
            title={r.pr.title}
            className={cn(
              'my-1 line-clamp-2 text-[1.25rem] leading-tight font-semibold tracking-[-.025em] [overflow-wrap:anywhere] @3xl/detail:text-[1.42rem]',
            )}
          >
            {r.pr.title}
          </h1>
          <div className="flex min-h-10 flex-wrap items-center gap-x-2 gap-y-1 py-1 text-[.82rem] text-muted-foreground @md/detail:gap-x-3">
            <span
              className={cn(
                'inline-flex items-center gap-1.5 font-medium text-foreground',
                r.phase === 'failed' && 'text-destructive',
                r.phase === 'incomplete' && 'text-warning',
              )}
            >
              <OutcomeGlyph phase={r.phase} className="size-3.5" />
              {publishing ? 'Publishing' : statusLabel(r)}
            </span>
            {count && <span className="tnum">{countLabel(count)}</span>}
            {notice && <span className="text-warning">{NOTICE_LABEL[notice]}</span>}
            {summary && r.phase === 'completed' && (
              <span className="tnum @max-lg/detail:sr-only" title={coverage}>
                {plural(summary.completedFiles, 'file')}
              </span>
            )}
            <span className="hidden min-w-0 items-center gap-1.5 @md/detail:inline-flex">
              <Portrait
                name={r.pr.author}
                authorId={authorId ?? live?.authorId ?? r.pr.authorId}
                className="size-[18px]"
              />
              <span className="truncate @max-md/detail:sr-only">{r.pr.author}</span>
            </span>
            <span
              title={`${r.pr.head} → ${r.pr.base} · ${r.pr.headSha}`}
              className={cn(
                'font-mono text-xs',
                primary && !moved && '@max-[340px]/detail:sr-only',
              )}
            >
              {shortSha(r.pr.headSha)}
            </span>
            {moved && (
              <span
                className="text-xs text-warning"
                title={`Current PR head: ${shortSha(live.headSha)}`}
              >
                Newer commits
              </span>
            )}
            {files.length > 0 && (
              <span
                title={
                  wholeSeries
                    ? `${additions} added, ${deletions} removed lines across all passes`
                    : `${additions} added, ${deletions} removed lines in the captured diff`
                }
                className={cn(
                  'inline-flex gap-1.5 font-mono text-xs font-medium',
                  primary && '@max-lg/detail:hidden',
                  !primary && 'ml-auto',
                )}
              >
                <span className="text-success">+{additions}</span>
                <span className="text-destructive">−{deletions}</span>
              </span>
            )}
            {primary && (
              <div inert={compact} className="ml-auto shrink-0">
                {primary}
              </div>
            )}
          </div>
          {r.paused && (
            <p
              data-paused=""
              className="mb-1 flex max-w-prose items-start gap-1.5 text-[.82rem] leading-snug text-muted-foreground"
            >
              <PauseIcon aria-hidden className="mt-[3px] size-3.5 shrink-0" />
              <span>
                Automatic reviews are paused on this pull request. Comment{' '}
                <code className="font-mono text-[.78rem] text-foreground">/rook resume</code> on
                GitHub to turn them back on.
              </span>
            </p>
          )}
        </div>
      </div>
      {actions.error && (
        <p role="alert" className="flex items-center gap-2 text-sm text-destructive">
          <AlertCircleIcon aria-hidden className="size-4" />
          {actions.error}
        </p>
      )}
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={r.series ? 'Start over from the beginning?' : 'Run another review?'}
        description={`Start a new private review of ${r.repo} #${r.pr.number} at ${shortSha(r.pr.headSha)}.`}
        confirmLabel={label}
        pending={actions.retrying}
        onConfirm={() => {
          setConfirm(false)
          actions.retry()
        }}
      >
        <p className="text-sm text-muted-foreground">
          This uses a fresh budget and may incur provider charges. Your current results stay in the
          review history. Nothing is posted to GitHub.
        </p>
      </ConfirmDialog>
    </header>
  )
}
