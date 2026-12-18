import { useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { publishableGap } from '@rook/core'
import type { Finding, Publication, Review, PullStatus } from '@rook/core'
import { AlertCircleIcon } from 'lucide-react'
import { Button } from './ui/button'
import { Spinner } from './ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs'
import { ReviewTimeline } from './timeline'
import { FindingsPanel } from './findings'
import { DiffView } from './diff-view'
import type { DiffFocus } from './diff-view'
import { PublicationPreview } from './publication'
import { PublishPanel } from './publish-review'
import type { PublishState } from './publish-review'
import { FollowUpPanel } from './review-memory'
import { ReviewHeader } from './review-header'
import { SeriesPanel } from './series-panel'
import type { SeriesNav } from './series-panel'
import { parseDiff } from '../lib/diff'
import type { DiffFile } from '../lib/diff'
import { plural } from '../lib/format'
import { spansPasses } from '../lib/publish'
import { isActive, reviewElapsedMs } from '../lib/review'
import { cn } from '../lib/utils'

export type WorkspaceTab = 'findings' | 'diff' | 'github' | 'activity'
export const WORKSPACE_TABS: ReadonlyArray<WorkspaceTab> = [
  'findings',
  'diff',
  'github',
  'activity',
]

export interface PublicationState {
  appSlug?: string
  data?: Publication
  isLoading: boolean
  error?: string
  retry?: () => void
  /** Explicit one-time publish, when available. */
  publish?: PublishState
}

export interface ReviewActions {
  cancel: () => void
  /** Starts a new private review from scratch. */
  retry: () => void
  /** Another private pass on the same revision; only offered when the review has a series. */
  continueReview?: () => void
  cancelling: boolean
  retrying: boolean
  continuing?: boolean
  error?: string
}

export interface SeriesViewState {
  data?: { files: Array<DiffFile>; findings: Array<Finding>; totalLines?: number }
  loading: boolean
  error?: string
  retry: () => void
}

export interface ReviewWorkspaceProps {
  badge?: Pick<PullStatus, 'state' | 'mergeable'>
  authorId?: number
  pullStatus?: PullStatus
  review: Review
  publication: PublicationState
  now: number
  tab: WorkspaceTab
  onTabChange: (tab: WorkspaceTab) => void
  diffFocus?: DiffFocus
  focusKey?: string
  scope?: 'pass' | 'whole'
  showWhole?: () => void
  issue?: number
  onIssueChange?: (issue: number) => void
  repositoryLink?: ReactNode
  onViewInDiff: (path: string, line: number) => void
  actions: ReviewActions
  /** True while only list-level data is loaded (diff and full activity still arriving). */
  detailLoading?: boolean
  /** Mobile back affordance supplied by the route. */
  leading?: ReactNode
  /** Links to the previous and next pass of a continued review. */
  seriesNav?: SeriesNav
  /** The review history picker, supplied by the route so this component stays router-free. */
  history?: ReactNode
  /** Link to the review this one followed up on, supplied by the route. */
  followUpLink?: ReactNode
  /**
   * The whole-series findings and files of a continuation, supplied only for one. While
   * it is loading or failed, the workspace shows this pass alone and says so.
   */
  seriesView?: SeriesViewState
  /** Shows the focus-mode toggle in the header when supplied. */
  onToggleFocus?: () => void
  /** Whether focus mode is on; drives the toggle's pressed state. */
  focused?: boolean
  /** A slim line above the header, such as a pointer to a newer run, supplied by the route. */
  notice?: ReactNode
}

export function defaultTab(review: Pick<Review, 'phase'>, wide: boolean): WorkspaceTab {
  return isActive(review.phase) && !wide ? 'activity' : 'findings'
}

/** Horizontal padding shared by the header, tab row and tab panels; tracks the panel width. */
const PAD = 'px-4 @md/detail:px-5 @3xl/detail:px-7 @5xl/detail:px-9'
/** For lines the route puts above the header, so they align with it. */
export const DETAIL_PAD = PAD

export function ReviewWorkspace(props: ReviewWorkspaceProps) {
  const { review, now, onViewInDiff, actions } = props
  const passFiles = useMemo(() => parseDiff(review.diff), [review.diff])
  const passFindings = review.result?.findings ?? []
  const elapsed = reviewElapsedMs(review, now)
  const tab = props.tab
  const active = isActive(review.phase)
  const hasResult = Boolean(review.result)
  // Once a publish is under way a write may already have reached GitHub, so there is nothing
  // left to cancel or re-run until it settles.
  const publishing = review.phase === 'publishing' || Boolean(props.publication.publish?.pending)

  const scope = props.scope ?? 'whole'
  const [issue, setIssue] = useState<{ id: string; number: number }>()
  // Never resize a scroll viewport in response to its own scroll position.
  const compact = props.focused === true
  const seriesView =
    props.seriesView &&
    (active || review.phase === 'completed' || review.phase === 'incomplete') &&
    review.series?.previousId
      ? props.seriesView
      : undefined
  const aggregate = seriesView && scope === 'whole' ? seriesView.data : undefined
  const files = aggregate?.files ?? passFiles
  const findings = aggregate?.findings ?? passFindings
  const scopeBar =
    seriesView &&
    (scope === 'pass' ? (
      <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
        <span>Pass {review.series?.pass} only</span>
        <Button variant="link" size="sm" onClick={props.showWhole}>
          Show whole review
        </Button>
      </div>
    ) : (
      !aggregate &&
      (seriesView.error ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
          Couldn’t load the whole review. Showing this pass only. {seriesView.error}
          <Button variant="outline" size="sm" onClick={seriesView.retry}>
            Retry
          </Button>
        </div>
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          Loading the whole review. Showing this pass only for now.
        </p>
      ))
    ))
  return (
    <div className="@container/detail flex h-full min-h-0 min-w-0 flex-col">
      {props.notice}
      <ReviewHeader
        key={review.id}
        tab={tab}
        compact={compact}
        canPreview={Boolean(props.publication.publish)}
        badge={props.badge}
        authorId={props.authorId}
        repositoryLink={props.repositoryLink}
        totalLines={aggregate?.totalLines}
        onTabChange={props.onTabChange}
        pullStatus={props.pullStatus}
        review={review}
        files={files}
        wholeSeries={Boolean(aggregate)}
        elapsedMs={elapsed}
        actions={actions}
        publishing={publishing}
        leading={props.leading}
        history={props.history}
        focused={props.focused}
        onToggleFocus={props.onToggleFocus}
      />
      <Tabs
        value={tab}
        onValueChange={(v) => {
          const next = WORKSPACE_TABS.find((t) => t === v)
          if (next) {
            props.onTabChange(next)
          }
        }}
        className="min-h-0 min-w-0 flex-1 gap-0"
      >
        <div className={cn('flex shrink-0 items-center gap-4 border-b border-border', PAD)}>
          <div className="no-scrollbar -mb-px flex min-w-0 overflow-x-auto overflow-y-hidden">
            <TabsList
              variant="line"
              aria-label="Review sections"
              className="h-11 w-max gap-5 p-0 group-data-horizontal/tabs:h-11 @max-sm/detail:h-10 @max-sm/detail:gap-4 @max-sm/detail:group-data-horizontal/tabs:h-10"
            >
              <WsTab value="findings">
                Findings
                {(hasResult || aggregate) && <Count>{findings.length}</Count>}
              </WsTab>
              <WsTab value="diff">
                Diff
                {files.length > 0 && <Count>{files.length}</Count>}
              </WsTab>
              <WsTab value="github">
                <span>
                  GitHub<span className="@max-[340px]/detail:sr-only"> preview</span>
                </span>
              </WsTab>
              <WsTab value="activity">
                {active && (
                  <span
                    className="size-1.5 animate-rook-pulse rounded-full bg-primary"
                    aria-hidden
                  />
                )}
                Activity
              </WsTab>
            </TabsList>
          </div>
        </div>
        <TabsContent value="findings" className="min-h-0 overflow-y-auto overscroll-contain">
          <div className={cn('pt-5 pb-8 @3xl/detail:pt-6', PAD)}>
            <div className="mx-auto max-w-[61rem] min-w-0">
              <SeriesPanel
                review={review}
                nav={props.seriesNav}
                totalLines={seriesView?.data?.totalLines}
                onContinue={actions.continueReview}
                pending={actions.continuing}
                disabled={actions.retrying}
              />
              {scopeBar && <div className="mb-6 -mt-2">{scopeBar}</div>}
              <FollowUpPanel
                result={review.result}
                previous={props.followUpLink}
                {...(review.threads ? { threads: review.threads } : null)}
              />
              <FindingsPanel
                review={review}
                files={files}
                elapsedMs={elapsed}
                onViewInDiff={onViewInDiff}
                focusKey={props.focusKey}
                issue={
                  props.onIssueChange
                    ? props.issue
                    : issue?.id === review.id
                      ? issue.number
                      : undefined
                }
                onIssueChange={(number) => {
                  if (props.onIssueChange) {
                    props.onIssueChange(number)
                  } else {
                    setIssue({ id: review.id, number })
                  }
                }}
                onShowTab={props.onTabChange}
                keyboard={tab === 'findings'}
                findings={aggregate?.findings}
                totalLines={aggregate?.totalLines}
                scope={seriesView ? (aggregate ? 'whole' : 'pass') : undefined}
              />
            </div>
          </div>
        </TabsContent>
        <TabsContent value="diff" className="min-h-0 w-full overflow-y-auto overscroll-contain">
          {scopeBar && <div className={cn('border-b border-border py-2.5', PAD)}>{scopeBar}</div>}
          <DiffView
            files={files}
            findings={findings}
            focus={props.diffFocus}
            loading={props.detailLoading}
          />
        </TabsContent>
        <TabsContent value="github" className="min-h-0 overflow-y-auto overscroll-contain">
          <GithubTab
            pullStatus={props.pullStatus}
            review={review}
            // A finished series publishes as one review: anchor against every pass's diff, whichever
            // scope is selected above. Without that data an anchor cannot be checked, so none is shown.
            files={
              spansPasses(props.publication.data) ? (seriesView?.data?.files ?? []) : passFiles
            }
            publication={props.publication}
            publishing={publishing}
            pastPasses={Boolean(seriesView)}
            diffReady={Boolean(seriesView?.data)}
          />
        </TabsContent>
        <TabsContent value="activity" className="min-h-0 overflow-y-auto overscroll-contain">
          <div className={cn('mx-auto max-w-3xl py-6', PAD)}>
            {seriesView && (
              <PassNote className="mb-4">This activity is from this pass only.</PassNote>
            )}
            <ReviewTimeline review={review} now={now} onSelectFinding={onViewInDiff} />
          </div>
        </TabsContent>
      </Tabs>
    </div>
  )
}

function PassNote({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <p
      data-pass-note=""
      className={cn('text-[0.82rem] leading-snug text-muted-foreground', className)}
    >
      {children}
    </p>
  )
}

function WsTab({ value, children }: { value: WorkspaceTab; children: ReactNode }) {
  return (
    <TabsTrigger
      value={value}
      className={cn(
        'group/ws h-full flex-none rounded-none px-0 text-[0.87rem] font-medium text-muted-foreground hover:text-foreground',
        'aria-selected:text-primary data-[selected]:text-primary dark:data-[selected]:text-primary',
        'after:bg-primary group-data-horizontal/tabs:after:bottom-0',
        '@max-sm/detail:text-[0.83rem]',
      )}
    >
      {children}
    </TabsTrigger>
  )
}

function Count({ children }: { children: ReactNode }) {
  return (
    <span className="tnum rounded-[0.33rem] bg-muted @max-[340px]/detail:sr-only px-1.5 py-px text-[0.72rem] leading-[1.3] text-muted-foreground group-aria-selected/ws:bg-accent-soft group-aria-selected/ws:text-primary">
      {children}
    </span>
  )
}

function GithubTab({
  pullStatus,
  review,
  files,
  publication,
  publishing,
  pastPasses,
  diffReady,
}: {
  pullStatus?: PullStatus
  review: Review
  files: ReturnType<typeof parseDiff>
  publication: PublicationState
  publishing: boolean
  /** This review continues an earlier pass, so a pass-only plan needs saying. */
  pastPasses: boolean
  /** The whole series' diff is loaded, so anchors can be checked against it. */
  diffReady: boolean
}) {
  const blocked =
    review.preview && !publishing && publication.data?.confirmation && pullStatus
      ? pullStatus.state !== 'open'
        ? `This pull request is ${pullStatus.state === 'draft' ? 'a draft' : pullStatus.state}. This preview won’t be published.`
        : pullStatus.headSha !== review.pr.headSha || pullStatus.baseSha !== review.pr.baseSha
          ? 'The pull request changed. Review the current revision before publishing.'
          : undefined
      : undefined
  const passes = spansPasses(publication.data) ? publication.data?.passes : undefined
  const note = passes ? (
    <PassNote>
      This preview covers all {plural(passes, 'pass', 'passes')} of this review.
      {!diffReady && ' Anchors are not checked against the diff until the whole review has loaded.'}
    </PassNote>
  ) : pastPasses ? (
    <PassNote>
      This preview covers this pass only. Findings from earlier passes are not part of it.
    </PassNote>
  ) : null
  return (
    <>
      {note && <div className="mx-auto w-full max-w-3xl px-4 pt-5 sm:px-6">{note}</div>}
      {blocked && (
        <div
          role="status"
          className="mx-auto w-full max-w-3xl px-4 pt-5 text-sm text-muted-foreground sm:px-6"
        >
          {blocked}
        </div>
      )}
      {publication.publish && !blocked && (
        <PublishPanel
          review={review}
          publication={publication.data}
          publish={publication.publish}
          publishing={publishing}
        />
      )}
      <GithubPlan review={review} files={files} publication={publication} publishing={publishing} />
    </>
  )
}

function GithubPlan({
  review,
  files,
  publication,
  publishing,
}: {
  review: Review
  files: ReturnType<typeof parseDiff>
  publication: PublicationState
  publishing: boolean
}) {
  if (publication.isLoading) {
    return (
      <div className="flex items-center gap-2 px-6 py-10 text-sm text-muted-foreground">
        <Spinner /> Rendering the publication plan…
      </div>
    )
  }
  if (publication.error) {
    return (
      <div className="mx-auto max-w-xl px-6 py-10">
        <p className="flex items-start gap-2 text-sm text-destructive">
          <AlertCircleIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
          {publication.error}
        </p>
        {publication.retry && (
          <Button variant="outline" size="sm" className="mt-3" onClick={publication.retry}>
            Try again
          </Button>
        )}
      </div>
    )
  }
  if (!publication.data) {
    return (
      <div className="mx-auto max-w-xl px-6 py-10 text-sm text-muted-foreground">
        {isActive(review.phase)
          ? 'Proposed comments will appear here when the review finishes.'
          : 'No publication plan is available for this run.'}
      </div>
    )
  }
  return (
    <PublicationPreview
      publication={publication.data}
      appSlug={publication.appSlug}
      files={files}
      preview={review.preview && !publishing}
      incomplete={review.phase === 'incomplete'}
      partial={review.result ? publishableGap(review.result) !== undefined : false}
    />
  )
}
