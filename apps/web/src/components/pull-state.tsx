import type { PullStatus } from '@rook/core'
import {
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
} from 'lucide-react'
import { cn } from '../lib/utils'

const states = {
  open: { label: 'Open', icon: GitPullRequestIcon, color: 'text-success' },
  merged: { label: 'Merged', icon: GitMergeIcon, color: 'text-primary' },
  closed: { label: 'Closed', icon: GitPullRequestClosedIcon, color: 'text-destructive' },
  draft: { label: 'Draft', icon: GitPullRequestDraftIcon, color: 'text-muted-foreground' },
} as const

/** GitHub's PR state is independent of the pinned review's outcome. Unknown
 * mergeability isn't a conflict, and a clean merge isn't CI or approval. */
export function PullState({
  state,
  mergeable,
  compact = false,
  className,
}: {
  state?: PullStatus['state']
  mergeable?: boolean
  compact?: boolean
  className?: string
}) {
  const view = state
    ? states[state]
    : { label: 'PR status unavailable', icon: GitPullRequestIcon, color: 'text-muted-foreground' }
  const Icon = view.icon
  const conflict = state === 'open' && mergeable === false
  const label = conflict ? 'Open · Conflicts' : view.label
  const title =
    state === 'open' && mergeable !== undefined
      ? conflict
        ? 'Open pull request with merge conflicts'
        : 'Open pull request · No merge conflicts reported'
      : label
  return (
    <span
      data-pr-state={state ?? 'unknown'}
      title={title}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 text-[0.8rem] font-medium',
        conflict ? 'text-warning' : view.color,
        className,
      )}
    >
      <Icon aria-hidden className={compact ? 'size-3.5' : 'size-4'} />
      <span className={cn((compact || !state) && 'sr-only')}>{label}</span>
    </span>
  )
}
