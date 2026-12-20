import { earlierConcern, groupWalkthrough, proposalGroups, verificationPending } from '@rook/core'
import { useMemo } from 'react'
import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import type { Finding, Review, ReviewResult, Severity } from '@rook/core'
import {
  ChevronRightIcon,
  CircleCheckIcon,
  CircleSlashIcon,
  CircleXIcon,
  FileDiffIcon,
  GitCompareIcon,
  HistoryIcon,
  Loader2Icon,
  TriangleAlertIcon,
} from 'lucide-react'
import { Button } from './ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs'
import { FindingPager, SEVERITY_LABEL } from './finding-pager'
import { ChangeMapSection } from './review-memory'
import { Markdown, renderInline } from '../lib/markdown'
import type { DiffFile } from '../lib/diff'
import { coverageModel } from '../lib/coverage'
import { diagnosticsModel, stopHeadline } from '../lib/diagnostics'
import { findingKey, isActive, sortFindings } from '../lib/review'
import { formatCount, formatDuration, plural } from '../lib/format'
import { cn } from '../lib/utils'

export interface FindingsPanelProps {
  review: Pick<
    Review,
    | 'phase'
    | 'result'
    | 'error'
    | 'policy'
    | 'model'
    | 'activity'
    | 'series'
    | 'learnings'
    | 'repositoryId'
  >
  files: Array<DiffFile>
  elapsedMs: number
  onViewInDiff: (path: string, line: number) => void
  /** `?finding=` deep link. */
  focusKey?: string
  issue?: number
  onIssueChange?: (issue: number) => void
  /** Lets stopped and clean states point at the Diff or Activity tab. */
  onShowTab?: (tab: 'diff' | 'activity') => void
  /** `[` / `]` finding shortcuts; off while another tab is showing. */
  keyboard?: boolean
  /** Findings from every pass in the series; used instead of this pass's own when `scope` is `whole`. */
  findings?: Array<Finding>
  /**
   * Set for a completed continuation. `whole` lists the findings above; `pass` is this pass only
   * and never reads as a clean series. Either way the review details below are this pass's.
   */
  totalLines?: number
  scope?: 'whole' | 'pass'
}

const ACTIVE_SUB: Partial<Record<Review['phase'], string>> = {
  verifying: 'Checking each potential issue against the code before reporting it.',
  investigating: 'Checking the changes against the rest of the repository.',
  publishing: 'Checking the latest revision and sending the review to GitHub.',
}

const BUDGET_ERROR = 'No part of the change could be reviewed: request or token budget exhausted'

export function FindingsPanel({
  review,
  files,
  elapsedMs,
  onViewInDiff,
  focusKey: initialFocus,
  issue,
  onIssueChange,
  onShowTab,
  keyboard = true,
  findings: wholeFindings,
  totalLines,
  scope,
}: FindingsPanelProps) {
  const { result, phase } = review
  const active = isActive(phase)
  const whole = scope === 'whole'
  const shown = whole ? wholeFindings : result?.findings
  const findings = useMemo(() => sortFindings(shown ?? []), [shown])
  const selected = issue ? findings[issue - 1] : undefined
  const focusKey = selected ? findingKey(selected) : initialFocus
  const incomplete = Boolean(result) && (!result?.complete || phase === 'incomplete')

  let body: ReactNode
  if (active && !result) {
    body = (
      <>
        <StateHeading
          icon={<Loader2Icon aria-hidden className="size-5 animate-spin text-primary" />}
          title="Review in progress"
          sub={
            ACTIVE_SUB[phase] ?? 'Preparing the repository and checking which files are in scope.'
          }
          align="start"
        />
        {review.activity.length > 0 && (
          <div className="mt-4 flex min-w-0 items-center gap-2 rounded-lg bg-accent-soft px-3 py-2.5 text-[0.88rem]">
            <span
              aria-hidden
              className="size-1.5 shrink-0 animate-rook-pulse rounded-full bg-primary"
            />
            <span className="shrink-0 font-medium text-primary">Latest activity</span>
            <span className="truncate text-foreground/90" title={review.activity.at(-1)?.message}>
              {review.activity.at(-1)?.message}
            </span>
          </div>
        )}
        {whole && findings.length > 0 ? (
          <div className="mt-6">
            <FindingPager
              findings={findings}
              files={files}
              focusKey={focusKey}
              onIssueChange={onIssueChange}
              onViewInDiff={onViewInDiff}
              keyboard={keyboard}
            />
          </div>
        ) : (
          <ChangedFiles
            files={files}
            label={whole ? 'Captured changes' : 'Changes under review'}
            onViewInDiff={onViewInDiff}
          />
        )}
      </>
    )
  } else if (phase === 'failed' || phase === 'cancelled' || phase === 'superseded' || !result) {
    const failed = phase === 'failed'
    body = (
      <>
        <StateHeading
          icon={
            failed ? (
              <CircleXIcon aria-hidden className="size-8 text-destructive" />
            ) : (
              <CircleSlashIcon aria-hidden className="size-8 text-muted-foreground" />
            )
          }
          title={
            failed
              ? 'The review failed'
              : phase === 'cancelled'
                ? 'Cancelled'
                : phase === 'superseded'
                  ? 'Superseded'
                  : 'No result'
          }
          tone={failed ? 'text-destructive' : undefined}
          sub={
            failed
              ? review.error?.startsWith(BUDGET_ERROR)
                ? 'The review budget couldn’t cover the first group of changes. Retry the review or adjust the limits in Settings.'
                : (review.error ?? 'No result was produced.')
              : phase === 'cancelled'
                ? 'This run was stopped before it finished. Nothing from it was posted.'
                : phase === 'superseded'
                  ? 'A newer review replaced this run.'
                  : 'No result was stored for this run.'
          }
          action={
            onShowTab && (
              <Button variant="outline" size="sm" onClick={() => onShowTab('activity')}>
                <HistoryIcon data-icon="inline-start" />
                View activity
              </Button>
            )
          }
        />
        {failed && (
          <ChangedFiles files={files} label="Captured changes" onViewInDiff={onViewInDiff} />
        )}
      </>
    )
  } else if (incomplete) {
    body = (
      <>
        {!review.series && (
          <IncompleteNotice
            result={result}
            series={whole ? review.series : undefined}
            totalLines={totalLines}
          />
        )}
        {findings.length > 0 && (
          <div className="mt-6">
            <FindingPager
              findings={findings}
              files={files}
              focusKey={focusKey}
              onIssueChange={onIssueChange}
              onViewInDiff={onViewInDiff}
              keyboard={keyboard}
            />
          </div>
        )}
      </>
    )
  } else if (findings.length === 0) {
    // An empty list only describes this pass. If earlier passes reported findings, the series is
    // not clean, so say what this pass found instead of calling the review clean.
    const earlier = whole ? 0 : (review.series?.priorFindings ?? 0)
    // Concerns from the previous review that this one did not confirm as fixed. Nothing new is
    // not the same as nothing left.
    const carried = result.followUp?.findings.some(earlierConcern)
    // A pass-only view of a continuation can't vouch for the series, even before it has loaded.
    const passOnly = earlier > 0 || carried || scope === 'pass'
    body = (
      <StateHeading
        icon={
          passOnly ? (
            <CircleSlashIcon aria-hidden className="size-8 text-muted-foreground" />
          ) : (
            <CircleCheckIcon aria-hidden className="size-8 text-success" />
          )
        }
        title={
          carried
            ? 'No new issues, earlier findings need a look'
            : passOnly
              ? 'No new issues in this pass'
              : 'No issues found'
        }
        sub={
          carried
            ? 'See the follow-up above for details.'
            : earlier > 0
              ? `Earlier passes in this series reported ${plural(earlier, 'finding')}. Open a previous pass to see ${earlier === 1 ? 'it' : 'them'}.`
              : passOnly
                ? 'This view covers only this pass, not the whole series.'
                : whole
                  ? 'No pass in this series reported a verified issue.'
                  : result.skipped.length
                    ? `Rook found no issues in the changes it reviewed. It skipped ${plural(result.skipped.length, 'file')}, listed below.`
                    : 'Rook found no verified issues in the reviewed changes.'
        }
        action={
          onShowTab &&
          files.length > 0 && (
            <Button variant="outline" size="sm" onClick={() => onShowTab('diff')}>
              <FileDiffIcon data-icon="inline-start" />
              See reviewed files
            </Button>
          )
        }
      />
    )
  } else {
    body = (
      <>
        <h2 className="sr-only">{plural(findings.length, 'finding')}</h2>
        {findings.length > 1 && <p className="sr-only">{severityCounts(findings)}</p>}
        <FindingPager
          findings={findings}
          files={files}
          focusKey={focusKey}
          onIssueChange={onIssueChange}
          onViewInDiff={onViewInDiff}
          keyboard={keyboard}
        />
      </>
    )
  }

  return (
    <div className="min-w-0">
      {body}
      {result && (
        <ReviewDetails
          review={review}
          result={result}
          policy={review.policy}
          model={review.model}
          elapsedMs={elapsedMs}
          passOnly={scope !== undefined}
          whole={whole}
        />
      )}
    </div>
  )
}

function severityCounts(findings: ReadonlyArray<{ severity: Severity }>) {
  const out: Array<string> = []
  for (const severity of ['critical', 'major', 'minor'] as const) {
    const n = findings.filter((f) => f.severity === severity).length
    if (n > 0) {
      out.push(`${n} ${SEVERITY_LABEL[severity].toLowerCase()}`)
    }
  }
  return out.join(' · ')
}

/** Centered state like the prototype's empty panel; `align="start"` for live progress. */
function StateHeading({
  icon,
  title,
  sub,
  tone,
  action,
  align = 'center',
}: {
  icon: ReactNode
  title: string
  sub?: string
  tone?: string
  action?: ReactNode
  align?: 'center' | 'start'
}) {
  return (
    <div
      className={cn(
        'flex flex-col gap-2',
        align === 'center'
          ? 'items-center px-2 pt-8 pb-4 text-center @lg/detail:pt-14'
          : 'items-start',
      )}
    >
      <div className={cn(align === 'center' ? 'mb-1' : 'flex items-center gap-2.5')}>
        {icon}
        {align === 'start' && (
          <h2 className={cn('text-[1.15rem] leading-snug font-semibold tracking-tight', tone)}>
            {title}
          </h2>
        )}
      </div>
      {align === 'center' && (
        <h2 className={cn('text-[1.2rem] leading-snug font-semibold tracking-[-0.02em]', tone)}>
          {title}
        </h2>
      )}
      {sub && (
        <p
          className={cn(
            'max-w-[26rem] text-[0.88rem] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]',
            align === 'start' && 'max-w-prose',
          )}
        >
          {sub}
        </p>
      )}
      {action && <div className="mt-2">{action}</div>}
    </div>
  )
}

function IncompleteNotice({
  result,
  series,
  totalLines,
  continuable,
}: {
  result: ReviewResult
  continuable?: boolean
  series?: Review['series']
  totalLines?: number
}) {
  if (verificationPending(result)) {
    return (
      <p className="text-sm text-muted-foreground">
        All changed lines were reviewed. Verification is pending for{' '}
        {plural(result.coverage?.unverified ?? 0, 'possible issue')}.
      </p>
    )
  }
  const stops = result.diagnostics?.stops ?? []
  const shortOnTokens = stops.some((s) => s.stage === 'investigation' && s.code === 'tokens')
  const c = result.coverage
  const why =
    shortOnTokens && c && c.reviewedLines < c.changedLines
      ? continuable
        ? 'This pass ran out of tokens. Continue the review to cover the rest.'
        : 'The token budget ran out before the remaining changes were reviewed. Split the pull request, or raise the token budget under Settings → Review limits.'
      : stopHeadline(diagnosticsModel(result))
  const scope =
    series && series.completedFiles < series.totalFiles
      ? `${plural(series.totalFiles - series.completedFiles, 'file')}${totalLines !== undefined && totalLines > series.reviewedLines ? ` and ${formatCount(totalLines - series.reviewedLines)} changed ${totalLines - series.reviewedLines === 1 ? 'line' : 'lines'}` : ''} remaining across the review.`
      : c && c.reviewedLines < c.changedLines
        ? `${formatCount(c.reviewedLines)} of ${formatCount(c.changedLines)} changed lines reviewed.`
        : 'Some review checks did not finish.'
  return (
    <div className="flex gap-3 rounded-lg border border-warning/35 bg-warning/8 px-4 py-3.5">
      <TriangleAlertIcon aria-hidden className="mt-1 size-4 shrink-0 text-warning" />
      <div className="min-w-0">
        <h2 className="text-[1.05rem] leading-snug font-semibold text-warning">
          Incomplete review
        </h2>
        <p className="mt-1 max-w-prose text-[0.88rem] leading-snug text-muted-foreground">
          {scope}{' '}
          {c &&
            c.reviewedLines === 0 &&
            c.changedLines > 0 &&
            result.summary &&
            'A summary alone doesn’t count as a finished review. '}
          {why ?? 'This is not a clean result.'}
        </p>
      </div>
    </div>
  )
}

function ChangedFiles({
  files,
  label,
  onViewInDiff,
}: {
  files: Array<DiffFile>
  label: string
  onViewInDiff: (path: string, line: number) => void
}) {
  if (!files.length) {
    return null
  }
  return (
    <section className="mt-7 w-full" aria-label={label}>
      <div className="mb-2 flex items-center justify-between text-eyebrow text-muted-foreground">
        <h3>{label}</h3>
        <span>{plural(files.length, 'file')}</span>
      </div>
      <ul className="m-0 grid list-none gap-2 p-0">
        {files.slice(0, 8).map((file) => {
          const first = file.hunks[0]?.lines
          const line =
            first?.find((l) => l.kind === 'add')?.newNo ?? first?.find((l) => l.newNo)?.newNo ?? 1
          return (
            <li key={file.path}>
              <button
                type="button"
                className="group flex w-full items-center gap-2.5 rounded-lg border border-border px-3.5 py-3 text-left font-mono text-[0.82rem] outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50"
                onClick={() => onViewInDiff(file.path, line)}
              >
                <GitCompareIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1 truncate" title={file.path}>
                  {file.path}
                </span>
                <span className="tnum text-success">+{file.additions}</span>
                <span className="tnum text-destructive">−{file.deletions}</span>
                <ChevronRightIcon
                  className="size-3.5 text-muted-foreground group-hover:text-foreground"
                  aria-hidden
                />
              </button>
            </li>
          )
        })}
      </ul>
      {files.length > 8 && (
        <button
          type="button"
          className="mt-3 rounded-sm text-sm font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
          onClick={() =>
            onViewInDiff(files[0].path, files[0].hunks[0]?.lines.find((l) => l.newNo)?.newNo ?? 1)
          }
        >
          View all {files.length} files in Diff →
        </button>
      )}
    </section>
  )
}

function ReviewDetails({
  review,
  result,
  policy,
  model,
  elapsedMs,
  passOnly,
  whole,
}: {
  result: ReviewResult
  policy?: ReadonlyArray<string>
  model: string
  elapsedMs: number
  review: FindingsPanelProps['review']
  /** Summary, usage and coverage belong to the pass being viewed, not the whole series. */
  passOnly?: boolean
  whole?: boolean
}) {
  const { pending, setAside } = proposalGroups(result)
  return (
    <section aria-label="Review details" className="mt-9 min-w-0 border-t border-border pt-6">
      <h3 className="mb-3 text-sm font-semibold">
        Review details
        {passOnly && <span className="font-normal text-muted-foreground"> · this pass only</span>}
      </h3>
      <Tabs
        defaultValue={
          result.summary ? 'summary' : result.walkthrough.length ? 'walkthrough' : 'diagnostics'
        }
        className="min-w-0 gap-4"
      >
        <TabsList
          aria-label="Review details"
          className="max-w-full shrink-0 flex-wrap group-data-horizontal/tabs:h-auto [&_[role=tab]]:h-8 @max-sm/detail:[&_[role=tab]]:px-1 @max-sm/detail:[&_[role=tab]]:text-xs"
        >
          {result.summary && <TabsTrigger value="summary">Summary</TabsTrigger>}
          {result.walkthrough.length > 0 && (
            <TabsTrigger value="walkthrough">Walkthrough</TabsTrigger>
          )}
          <TabsTrigger value="diagnostics">Diagnostics</TabsTrigger>
        </TabsList>
        <TabsContent value="summary">
          {result.summary && (
            <Markdown
              source={result.summary}
              className="mb-5 text-[0.9rem] text-[color-mix(in_oklch,var(--foreground)_80%,var(--muted-foreground))]"
            />
          )}
        </TabsContent>
        <TabsContent value="walkthrough">
          <div className="space-y-3 text-sm [overflow-wrap:anywhere]">
            {groupWalkthrough(result.walkthrough).map((group) => {
              const entries = group.files.map((file) => (
                <div key={file.path} className="leading-snug">
                  <code className="font-mono text-[0.78rem]">{file.path}</code>
                  <p className="mt-0.5 text-muted-foreground">{renderInline(file.description)}</p>
                </div>
              ))
              if (group.files.length === 1) {
                return entries
              }
              return (
                <section key={group.label}>
                  <h4 className="mb-2 flex items-center justify-between gap-2 font-medium">
                    <code>{group.label}</code>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {plural(group.files.length, 'file')}
                    </span>
                  </h4>
                  <div className="space-y-2 border-l border-border pl-3">{entries}</div>
                </section>
              )
            })}
          </div>
        </TabsContent>
        <TabsContent value="diagnostics">
          {review.series && (
            <p className="mb-4 text-sm text-muted-foreground">
              {formatCount(review.series.completedFiles)} of {formatCount(review.series.totalFiles)}{' '}
              files · {formatCount(review.series.reviewedLines)} lines reviewed across{' '}
              {plural(review.series.pass, 'pass', 'passes')}.
            </p>
          )}
          <Usage result={result} model={model} elapsedMs={elapsedMs} />
          <CoverageSection result={result} passOnly={whole} />
          <ChangeMapSection result={result} />
          <DiagnosticsSection result={result} />
          <Proposals title="Verification pending" items={pending} />
          <Proposals title="Set aside" items={setAside} />
          {(result.skipped.length > 0 || (!result.complete && !verificationPending(result))) && (
            <DetailSection title="Skipped coverage" count={result.skipped.length}>
              {result.skipped.length ? (
                <ul className="m-0 list-none space-y-1.5 p-0">
                  {result.skipped.map((s) => (
                    <li
                      key={s.path}
                      className="flex flex-wrap items-baseline gap-x-2 text-[0.88rem]"
                    >
                      <code className="font-mono text-[0.78rem] [overflow-wrap:anywhere]">
                        {s.path}
                      </code>
                      <span className="text-muted-foreground">{s.reason}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-[0.88rem] text-muted-foreground">
                  No files were listed as skipped, but the review didn’t finish.
                </p>
              )}
            </DetailSection>
          )}
          {review.learnings && review.learnings.length > 0 && (
            <DetailSection title="Learnings included" count={review.learnings.length}>
              <ul className="m-0 list-none space-y-2.5 p-0">
                {review.learnings.map((l) => (
                  <li key={l.id} className="text-[0.86rem] leading-snug [overflow-wrap:anywhere]">
                    {l.text}
                    <span className="mt-0.5 block text-[0.78rem] text-muted-foreground">
                      {l.path === null ? (
                        'Whole repository'
                      ) : (
                        <code className="font-mono">{l.path}</code>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
              {review.repositoryId && (
                <Link
                  to="/repositories"
                  search={{ repo: review.repositoryId, panel: 'learnings' }}
                  className="mt-3 inline-flex min-h-8 items-center rounded-sm text-[0.84rem] font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Manage learnings
                </Link>
              )}
              <p className="mt-2 max-w-prose text-[0.82rem] leading-snug text-muted-foreground">
                Rook sent these to the model as guidance for this review, as they read then.
              </p>
            </DetailSection>
          )}
          {policy && policy.length > 0 && (
            <DetailSection title="Applied guidance" count={policy.length}>
              <ul className="m-0 list-none space-y-1.5 p-0">
                {policy.map((p, i) => (
                  <li
                    key={i}
                    className="font-mono text-[0.76rem] leading-snug break-words text-muted-foreground"
                  >
                    {p}
                  </li>
                ))}
              </ul>
            </DetailSection>
          )}
        </TabsContent>
      </Tabs>
    </section>
  )
}

function Proposals({ title, items }: { title: string; items: ReviewResult['rejected'] }) {
  if (!items.length) {
    return null
  }
  return (
    <DetailSection title={title} count={items.length}>
      <ul className="m-0 list-none space-y-2 p-0">
        {items.map((r, index) => (
          <li key={index} className="text-[0.88rem] leading-snug [overflow-wrap:anywhere]">
            {r.title}
            <p className="mt-0.5 text-muted-foreground">{r.reason}</p>
          </li>
        ))}
      </ul>
    </DetailSection>
  )
}

function DetailSection({
  title,
  count,
  children,
}: {
  title: string
  count?: number
  children: ReactNode
}) {
  return (
    <section className="mt-5 border-t border-border pt-4">
      <h4 className="mb-3 text-sm font-medium">
        {title}
        {count !== undefined && <span className="ml-2 text-muted-foreground">{count}</span>}
      </h4>
      {children}
    </section>
  )
}

function CoverageSection({ result, passOnly }: { result: ReviewResult; passOnly?: boolean }) {
  const model = useMemo(() => coverageModel(result), [result])
  // Older results never recorded coverage; show nothing rather than a guess.
  if (!model) {
    return null
  }
  return (
    <DetailSection title={passOnly ? 'Coverage · this pass' : 'Coverage'}>
      <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-2.5 text-[0.82rem] @xl/detail:grid-cols-3">
        {model.rows.map((row) => (
          <div key={row.key} className="min-w-0" data-short={row.short ? '' : undefined}>
            <dt className="text-eyebrow text-muted-foreground">{row.label}</dt>
            <dd className={cn('tnum mt-1 truncate', row.short && 'font-medium text-warning')}>
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
      <p
        className={cn(
          'mt-3 max-w-prose text-[0.82rem] leading-snug',
          model.partial ? 'text-warning' : 'text-muted-foreground',
        )}
      >
        {model.note}
      </p>
    </DetailSection>
  )
}

function DiagnosticsSection({ result }: { result: ReviewResult }) {
  const model = useMemo(() => diagnosticsModel(result), [result])
  // Older results never recorded per-stage usage; show nothing rather than a guess.
  if (!model) {
    return null
  }
  return (
    <DetailSection title="Usage by stage">
      {model.stopped && (
        <div className="mb-3 text-[0.82rem] leading-snug">
          <p className={cn('font-medium', !result.complete && 'text-warning')}>
            {result.complete ? 'Limits reached, but the review finished' : 'Why the review stopped'}
          </p>
          <ul className="m-0 mt-1 list-none space-y-1 p-0">
            {model.stops.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        </div>
      )}
      <ul
        className="m-0 grid list-none gap-2.5 p-0 text-[0.82rem] @xl/detail:grid-cols-3"
        aria-label="Usage by stage"
      >
        {model.stages.map((s) => (
          <li key={s.key} className="min-w-0" data-stopped={s.stops.length ? '' : undefined}>
            <span className={cn('font-medium', s.stops.length > 0 && 'text-warning')}>
              {s.label}
            </span>
            <span className="tnum block text-muted-foreground">{s.activity}</span>
            <span className="tnum block text-muted-foreground">Tokens {s.tokens}</span>
          </li>
        ))}
      </ul>
      <p className="mt-3 max-w-prose text-[0.82rem] leading-snug text-muted-foreground">
        These are the counts your provider reported. Unknown means it didn’t report one.
      </p>
    </DetailSection>
  )
}

function Usage({
  result,
  model,
  elapsedMs,
}: {
  result: ReviewResult
  model: string
  elapsedMs: number
}) {
  const u = result.usage
  return (
    <dl className="mb-5 grid grid-cols-2 gap-x-4 gap-y-3 text-[0.86rem] @xl/detail:grid-cols-4">
      <Stat label="Model" value={model} mono />
      <Stat label="Elapsed" value={formatDuration(elapsedMs)} />
      <Stat label="Tool calls" value={formatCount(u.toolCalls)} />
      <Stat
        label="Tokens in / out"
        value={
          u.reported
            ? `≥${formatCount(u.reported.inputTokens)} / ≥${formatCount(u.reported.outputTokens)}`
            : `${formatCount(u.inputTokens)} / ${formatCount(u.outputTokens)}`
        }
        hint={
          u.reported
            ? `At least this much. ${plural(u.reported.missingRequests, 'request')} had no usage reported.`
            : u.inputTokens === null || u.outputTokens === null
              ? 'The provider didn’t report usage'
              : 'Total reported usage for every request in this review, retries included'
        }
      />
    </dl>
  )
}

function Stat({
  label,
  value,
  mono,
  hint,
}: {
  label: string
  value: string
  mono?: boolean
  hint?: string
}) {
  return (
    <div className="min-w-0" title={hint}>
      <dt className="text-eyebrow text-muted-foreground">{label}</dt>
      <dd className={cn('mt-1 truncate tnum', mono && 'font-mono text-[0.78rem]')} title={value}>
        {value}
      </dd>
    </div>
  )
}
