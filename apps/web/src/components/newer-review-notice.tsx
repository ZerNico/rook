import { Link } from '@tanstack/react-router'
import type { Review } from '@rook/core'
import { ArrowRightIcon, GitCommitHorizontalIcon } from 'lucide-react'
import type { ReviewSearch } from '../lib/search'
import { shortSha } from '../lib/format'
import { isActive } from '../lib/review'
import { cn } from '../lib/utils'

/** What the notice says about the newer run. Plain words, no claim about its outcome. */
export function newerReviewText(newer: Pick<Review, 'phase' | 'pr'>): string {
  const sha = shortSha(newer.pr.headSha)
  return isActive(newer.phase)
    ? `Rook started a newer review for the push at ${sha}.`
    : `There is a newer review for the push at ${sha}.`
}

/**
 * A slim line above an older run of a pull request that has a newer one. The live region stays
 * mounted, so the line is announced politely when a newer run arrives while the reader is here.
 */
export function NewerReviewNotice({
  newer,
  search,
  className,
}: {
  newer: Review | undefined
  search: ReviewSearch
  className?: string
}) {
  return (
    <div role="status" aria-live="polite" className="shrink-0">
      {newer && (
        <div
          data-newer-review={newer.id}
          className={cn(
            'flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-well py-2 text-[0.82rem] leading-snug text-muted-foreground',
            className,
          )}
        >
          <span className="flex min-w-0 items-start gap-2">
            <GitCommitHorizontalIcon aria-hidden className="mt-px size-4 shrink-0" />
            <span className="min-w-0">{newerReviewText(newer)}</span>
          </span>
          <Link
            to="/reviews/$id"
            params={{ id: newer.id }}
            search={search}
            className="inline-flex shrink-0 items-center gap-1 rounded-sm font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            Open it<span className="sr-only">, the newer review</span>
            <ArrowRightIcon aria-hidden className="size-3.5" />
          </Link>
        </div>
      )}
    </div>
  )
}
