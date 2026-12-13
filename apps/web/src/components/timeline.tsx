import { useMemo, useState } from 'react'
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
import { activityNotice, NOTICE_LABEL, sortFindings } from '../lib/review'
import { cn } from '../lib/utils'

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
            chosen={chosen}
            setChosen={setChosen}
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
  chosen,
  setChosen,
  notice,
  result,
  onSelectFinding,
}: {
  group: PhaseGroup
  open: boolean
  onOpenChange: (open: boolean) => void
  chosen: Record<string, boolean>
  setChosen: React.Dispatch<React.SetStateAction<Record<string, boolean>>>
  notice?: string
  result?: ReviewResult
  onSelectFinding?: (path: string, line: number) => void
}) {
  const hasBody = group.entries.length > 0 || (group.key === 'verifying' && !!result)
  const lastEntry = group.entries.at(-1)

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
      {notice && (
        <span className="rounded-sm bg-warning/10 px-1.5 py-px text-[0.7rem] font-medium text-warning">
          {notice}
        </span>
      )}
      {group.summary && (
        <span className="order-last basis-full text-xs leading-snug text-muted-foreground">
          {group.summary}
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
      <div
        className={cn(
          'min-w-0 flex-1 pb-3',
          group.state === 'active' &&
            'rounded-md bg-linear-to-b from-accent-soft to-transparent px-2.5',
        )}
      >
        {hasBody ? (
          <Collapsible open={open} onOpenChange={onOpenChange}>
            <CollapsibleTrigger className="group flex w-full items-center gap-1 rounded-sm py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
              {header}
              <ChevronRightIcon
                aria-hidden
                className="size-3.5 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-90"
              />
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="space-y-1 pt-0.5 pb-1">
                {group.entries.map((entry) => (
                  <EntryView
                    key={entry.key}
                    entry={entry}
                    phaseKey={group.key}
                    isActiveTail={group.state === 'active' && entry === lastEntry}
                    chosen={chosen}
                    setChosen={setChosen}
                  />
                ))}
                {group.key === 'verifying' && result && (
                  <Decisions result={result} onSelectFinding={onSelectFinding} />
                )}
              </div>
            </CollapsibleContent>
          </Collapsible>
        ) : (
          <div className="flex items-center gap-1 py-1.5">{header}</div>
        )}
      </div>
    </li>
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

function EntryView({
  entry,
  phaseKey,
  isActiveTail,
  chosen,
  setChosen,
}: {
  entry: TimelineEntry
  phaseKey: string
  isActiveTail: boolean
  chosen: Record<string, boolean>
  setChosen: React.Dispatch<React.SetStateAction<Record<string, boolean>>>
}) {
  if (entry.kind === 'note' || entry.kind === 'verification') {
    // The phase summary carries the counter; repeating it on every step would count twice.
    return (
      <p className="py-0.5 text-[0.84rem] leading-snug text-muted-foreground">{entry.message}</p>
    )
  }

  // ToolGroup
  const key = `${phaseKey}:${entry.key}`
  const open = chosen[key] ?? isActiveTail
  const Icon = TOOL_ICON[entry.tool] ?? WrenchIcon
  const preview = entry.items
    .map((i) => i.path ?? i.message)
    .slice(0, 3)
    .join(', ')
  return (
    <Collapsible open={open} onOpenChange={(o) => setChosen((c) => ({ ...c, [key]: o }))}>
      <CollapsibleTrigger className="group flex w-full min-w-0 items-center gap-1.5 rounded-sm py-1 text-left text-[0.84rem] outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
        <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 font-medium">{toolTitle(entry.tool, entry.items.length)}</span>
        {!open && (
          <span className="min-w-0 flex-1 truncate font-mono text-[0.74rem] text-muted-foreground">
            {preview}
            {entry.items.length > 3 ? ` +${entry.items.length - 3}` : ''}
          </span>
        )}
        <ChevronRightIcon
          aria-hidden
          className="ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-90"
        />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="m-0 ml-[7px] list-none border-l border-border py-0.5 pl-3">
          {entry.items.map((item) => (
            <li key={item.id} className="flex items-baseline gap-2 py-0.5 text-xs">
              <span
                className="min-w-0 flex-1 truncate font-mono text-[0.74rem]"
                title={item.path ?? item.message}
              >
                {item.path ?? item.message}
              </span>
              {item.path && item.message && item.message !== item.path && (
                <span className="hidden max-w-[40%] truncate text-muted-foreground sm:inline">
                  {item.message}
                </span>
              )}
              <span className="tnum shrink-0 text-muted-foreground/70">
                +{formatDuration(item.offsetMs)}
              </span>
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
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
