import { useId, useMemo, useState } from 'react'
import type { Review, ReviewResult } from '@rook/core'
import {
  ChevronRightIcon,
  CircleAlertIcon,
  FileTextIcon,
  FolderSearchIcon,
  GitCompareIcon,
  SearchIcon,
  WrenchIcon,
} from 'lucide-react'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible'
import { StepGlyph, SeverityTag } from './status'
import { formatDuration, plural } from '../lib/format'
import { buildTimeline } from '../lib/timeline'
import type { PhaseGroup, StepState, TimelineEntry, TimelineEnd } from '../lib/timeline'
import { activityNotice, countLabel, NOTICE_LABEL, sortFindings } from '../lib/review'
import type { ProgressCount } from '../lib/review'
import { cn } from '../lib/utils'

/** Rows kept in view while a phase runs. Everything older is one click away, in a bounded box. */
const RECENT = 6
/** Paths listed for one grouped tool step when it is inspected. */
const DETAIL_PATHS = 12

/** The shared glyphs, plus amber for a phase that moved on with its own counter unfinished. */
function PhaseGlyph({ state }: { state: StepState }) {
  return state === 'partial' ? (
    <CircleAlertIcon aria-hidden className="size-4 shrink-0 text-warning" />
  ) : (
    <StepGlyph state={state} />
  )
}

/**
 * ReviewTimeline renders the typed view-model from lib/timeline. It accepts a review (live or
 * historical) and the current time; it holds only expansion state.
 */
export interface ReviewTimelineProps {
  review: Pick<
    Review,
    'phase' | 'preview' | 'activity' | 'error' | 'updatedAt' | 'createdAt' | 'result'
  >
  now: number
  onSelectFinding?: (path: string, line: number) => void
  className?: string
}

export function ReviewTimeline({ review, now, onSelectFinding, className }: ReviewTimelineProps) {
  const model = useMemo(() => buildTimeline(review, now), [review, now])
  // Expansion the user chose wins over the automatic default (open while active).
  const [chosen, setChosen] = useState<Record<string, boolean>>({})
  const notice = activityNotice(review)
  const activeGroup = model.groups.find((g) => g.state === 'active')

  const set = (key: string) => (open: boolean) => setChosen((c) => ({ ...c, [key]: open }))

  return (
    <div className={cn('relative', className)}>
      <p className="sr-only" aria-live="polite">
        {activeGroup ? `${activeGroup.label} in progress` : model.end.label}
      </p>
      <ol className="m-0 list-none p-0">
        {model.groups.map((group) => (
          <PhaseRow
            key={group.key}
            group={group}
            open={chosen[group.key] ?? (group.state === 'active' || group.state === 'failed')}
            onOpenChange={set(group.key)}
            notice={group.state === 'active' && notice ? NOTICE_LABEL[notice] : undefined}
            result={group.key === 'verifying' ? review.result : undefined}
            onSelectFinding={onSelectFinding}
          />
        ))}
        <EndRow end={model.end} />
      </ol>
    </div>
  )
}

function PhaseRow({
  group,
  open,
  onOpenChange,
  notice,
  result,
  onSelectFinding,
}: {
  group: PhaseGroup
  open: boolean
  onOpenChange: (open: boolean) => void
  notice?: string
  result?: ReviewResult
  onSelectFinding?: (path: string, line: number) => void
}) {
  const hasBody = group.entries.length > 0 || (group.key === 'verifying' && !!result)
  const counters = counterList(group)
  // While running, the live panel carries the counters and the newest step; the header keeps the
  // tool tally so nothing is stated twice.
  const live = group.state === 'active' && (group.entries.length > 0 || counters.length > 0)
  const summary = live ? group.tally : group.summary

  const header = (
    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span
        className={cn(
          'text-[0.93rem] font-medium',
          group.state === 'pending' && 'text-muted-foreground',
        )}
      >
        {group.label}
      </span>
      {group.state === 'partial' && <span className="sr-only">Not all finished.</span>}
      {notice && !live && <NoticeTag>{notice}</NoticeTag>}
      {summary && (
        <span className="order-last basis-full text-xs leading-snug text-muted-foreground">
          {summary}
        </span>
      )}
      {group.durationMs !== undefined && (
        <span className="tnum ml-auto shrink-0 text-xs text-muted-foreground">
          {formatDuration(group.durationMs)}
        </span>
      )}
    </span>
  )

  return (
    <li className="group/phase relative flex gap-2.5" data-state={group.state}>
      <div className="relative flex w-4 shrink-0 flex-col items-center pt-[9px]">
        <PhaseGlyph state={group.state} />
        <span
          aria-hidden
          className="mt-1 w-px flex-1 bg-border group-data-[state=done]/phase:bg-success/35 group-data-[state=partial]/phase:bg-warning/35"
        />
      </div>
      <div className="min-w-0 flex-1 pb-3">
        {hasBody ? (
          <Collapsible open={open} onOpenChange={onOpenChange}>
            <CollapsibleTrigger className="group flex w-full items-center gap-1 rounded-sm py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
              {header}
              <ChevronRightIcon
                aria-hidden
                className="size-3.5 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-90"
              />
            </CollapsibleTrigger>
            {live && <NowPanel group={group} counters={counters} notice={notice} />}
            <CollapsibleContent>
              <div className="pt-0.5 pb-1">
                {/* The newest step already sits in the live panel. */}
                <ActivityLog entries={live ? group.entries.slice(0, -1) : group.entries} />
                {group.key === 'verifying' && result && (
                  <Decisions result={result} onSelectFinding={onSelectFinding} />
                )}
              </div>
            </CollapsibleContent>
          </Collapsible>
        ) : (
          <>
            <div className="flex items-center gap-1 py-1.5">{header}</div>
            {live && <NowPanel group={group} counters={counters} notice={notice} />}
          </>
        )}
      </div>
    </li>
  )
}

function NoticeTag({ children }: { children: string }) {
  return (
    <span className="rounded-sm bg-warning/10 px-1.5 py-px text-[0.7rem] font-medium text-warning">
      {children}
    </span>
  )
}

/** Real counters only: files checked, and the phase's own groups or checks. */
function counterList(group: PhaseGroup): Array<ProgressCount> {
  return [group.counts.files, group.counts.units].filter((c): c is ProgressCount => Boolean(c))
}

/**
 * What the run is doing right now, in a fixed-size block so new events never move the page:
 * the real counters and the newest step on one line each. Nothing here is estimated.
 */
function NowPanel({
  group,
  counters,
  notice,
}: {
  group: PhaseGroup
  counters: Array<ProgressCount>
  notice?: string
}) {
  const latest = group.entries.at(-1)
  const lead = group.counts.files ?? group.counts.units
  return (
    <div
      data-live-panel=""
      className="my-1 min-w-0 rounded-md border border-border bg-muted/50 px-3 py-2"
    >
      {(counters.length > 0 || notice) && (
        <p className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[0.84rem]">
          {counters.map((c) => (
            <span key={c.kind} className="tnum font-medium">
              {countLabel(c)}
            </span>
          ))}
          {notice && <NoticeTag>{notice}</NoticeTag>}
        </p>
      )}
      {lead && (
        // A real ratio of the counter above; it carries no text and no estimate of its own.
        <div aria-hidden className="mt-1.5 h-1 overflow-hidden rounded-full bg-border">
          <div
            className="h-full rounded-full bg-primary motion-safe:transition-[width] motion-safe:duration-300"
            style={{ width: `${(lead.completed / lead.total) * 100}%` }}
          />
        </div>
      )}
      {latest && (
        <p className={cn('flex min-w-0 items-center gap-1.5 text-[0.84rem]', lead && 'mt-1.5')}>
          <span className="shrink-0 text-xs text-muted-foreground">Now</span>
          <EntryLine entry={latest} />
        </p>
      )}
    </div>
  )
}

/**
 * Newest first. The most recent rows stay in view; older ones open in a box of fixed maximum
 * height, so a long investigation neither grows the page nor needs a nested accordion.
 */
function ActivityLog({ entries }: { entries: Array<TimelineEntry> }) {
  const [all, setAll] = useState(false)
  const id = useId()
  const newest = useMemo(() => [...entries].reverse(), [entries])
  const recent = newest.slice(0, RECENT)
  const older = newest.slice(RECENT)
  if (!newest.length) {
    return null
  }
  return (
    <div className="min-w-0">
      <ul className="m-0 list-none space-y-0.5 p-0">
        {recent.map((entry) => (
          <li key={entry.key} className="flex min-w-0 items-center gap-1.5 py-0.5 text-[0.84rem]">
            <EntryLine entry={entry} />
          </li>
        ))}
      </ul>
      {older.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={all}
            aria-controls={id}
            onClick={() => setAll((v) => !v)}
            className="mt-1 inline-flex min-h-8 items-center gap-1 rounded-sm px-1 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ChevronRightIcon
              aria-hidden
              className={cn('size-3.5 motion-safe:transition-transform', all && 'rotate-90')}
            />
            {all ? 'Hide earlier events' : `Show ${plural(older.length, 'earlier event')}`}
          </button>
          <div
            id={id}
            hidden={!all}
            tabIndex={0}
            role="region"
            aria-label="Earlier activity"
            className="mt-0.5 max-h-72 overflow-y-auto overscroll-contain rounded-sm border-l border-border pl-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ul className="m-0 list-none space-y-0.5 p-0">
              {all &&
                older.map((entry) => (
                  <li
                    key={entry.key}
                    className="flex min-w-0 items-baseline gap-1.5 py-0.5 text-[0.84rem]"
                  >
                    <EntryLine entry={entry} detailed />
                  </li>
                ))}
            </ul>
          </div>
        </>
      )}
    </div>
  )
}

const TOOL_ICON: Record<string, typeof FileTextIcon> = {
  readFile: FileTextIcon,
  searchCode: SearchIcon,
  findFiles: FolderSearchIcon,
  getDiff: GitCompareIcon,
}

function toolTitle(tool: string, n: number): string {
  switch (tool) {
    case 'readFile':
      return `Read ${plural(n, 'file')}`
    case 'searchCode':
      return `Searched code ${n === 1 ? 'once' : `${n} times`}`
    case 'findFiles':
      return `Listed files ${n === 1 ? 'once' : `${n} times`}`
    case 'getDiff':
      return `Viewed ${plural(n, 'diff')}`
    default:
      return `${tool} ×${n}`
  }
}

/**
 * One step as a single truncated line, so rows keep one height. `detailed` wraps instead and
 * lists every path of a grouped tool step (up to a cap).
 */
function EntryLine({ entry, detailed }: { entry: TimelineEntry; detailed?: boolean }) {
  if (entry.kind !== 'tools') {
    // The phase counter is stated once, in the live panel or the phase summary.
    return (
      <span
        className={cn(
          'min-w-0 flex-1 leading-snug text-muted-foreground',
          detailed ? 'break-words' : 'truncate',
        )}
        title={entry.message}
      >
        {entry.message}
      </span>
    )
  }
  const Icon = TOOL_ICON[entry.tool] ?? WrenchIcon
  const texts = entry.items.map((i) => i.path ?? i.message)
  const shown = detailed ? DETAIL_PATHS : 3
  const preview = texts.slice(detailed ? 0 : -shown).slice(0, shown)
  const hidden = texts.length - preview.length
  return (
    <>
      <Icon
        aria-hidden
        className={cn('size-3.5 shrink-0 text-muted-foreground', detailed && 'translate-y-0.5')}
      />
      <span className="shrink-0 font-medium">{toolTitle(entry.tool, entry.items.length)}</span>
      <span
        className={cn(
          'min-w-0 flex-1 font-mono text-[0.74rem] text-muted-foreground',
          detailed ? 'break-all' : 'truncate',
        )}
        title={texts.join('\n')}
      >
        {preview.join(', ')}
        {hidden > 0 ? ` +${hidden}` : ''}
      </span>
    </>
  )
}

/** Concise verification decisions from the stored result; confirmed ones link to the diff. */
function Decisions({
  result,
  onSelectFinding,
}: {
  result: ReviewResult
  onSelectFinding?: (path: string, line: number) => void
}) {
  if (!result.findings.length && !result.rejected.length) {
    return null
  }
  return (
    <div className="mt-1.5 space-y-1 border-t border-dashed border-border pt-2">
      {sortFindings(result.findings).map((f) => (
        <div
          key={`${f.path}:${f.line}:${f.title}`}
          className="flex items-start gap-2 text-[0.84rem]"
        >
          <span className="mt-[3px] shrink-0 rounded-sm bg-success/10 px-1.5 py-px text-[0.68rem] font-medium text-success">
            Confirmed
          </span>
          <button
            type="button"
            onClick={() => onSelectFinding?.(f.path, f.line)}
            className="min-w-0 flex-1 rounded-sm text-left leading-snug underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            <SeverityTag severity={f.severity} className="mr-1.5" />
            {f.title}
            <span className="ml-1.5 font-mono text-[0.72rem] text-muted-foreground">
              {f.path}:{f.line}
            </span>
          </button>
        </div>
      ))}
      {result.rejected.map((r) => (
        <div key={r.title} className="flex items-start gap-2 text-[0.84rem]">
          <span className="mt-[3px] shrink-0 rounded-sm bg-muted px-1.5 py-px text-[0.68rem] font-medium text-muted-foreground">
            Dropped
          </span>
          <span className="min-w-0 flex-1 leading-snug text-muted-foreground">
            <span className="text-foreground">{r.title}</span>
            <span className="block">{r.reason}</span>
          </span>
        </div>
      ))}
    </div>
  )
}

function EndRow({ end }: { end: TimelineEnd }) {
  const tone =
    end.kind === 'failed'
      ? 'text-destructive'
      : end.kind === 'incomplete'
        ? 'text-warning'
        : end.kind === 'preview-ready' || end.kind === 'published'
          ? 'text-foreground'
          : 'text-muted-foreground'
  const glyph =
    end.kind === 'running'
      ? 'pending'
      : end.kind === 'failed'
        ? 'failed'
        : end.kind === 'cancelled' || end.kind === 'superseded'
          ? 'stopped'
          : 'done'
  return (
    <li className="flex gap-2.5">
      <div className="flex w-4 shrink-0 justify-center pt-[3px]">
        {end.kind === 'incomplete' ? (
          <StepGlyph state="stopped" className="text-warning" />
        ) : (
          <StepGlyph state={glyph} />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <p className={cn('text-[0.93rem] font-medium', tone)}>{end.label}</p>
        {end.detail && (
          <p className="text-[0.84rem] leading-snug break-words text-muted-foreground">
            {end.detail}
          </p>
        )}
      </div>
    </li>
  )
}
