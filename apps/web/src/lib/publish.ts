import type { Publication, Review } from '@rook/core'

/** What the reader is asked to confirm. `confirmation` is the server's digest of exactly this plan. */
export interface PublishTarget {
  confirmation: string
  comments: number
  /** Set only when the plan spans several passes of one series. */
  passes?: number
  /** True when publishing also edits Rook's own section of the pull request description. */
  description: boolean
}

/** The plan edits the PR description only when the server sent a non-blank summary section. */
export const hasDescription = (publication: Pick<Publication, 'description'> | undefined) =>
  typeof publication?.description === 'string' && publication.description.trim() !== ''

/**
 * A manual publish is offered only for a finished, complete, still-private review whose plan the
 * server marked eligible by returning a confirmation. The server decides; these checks only keep
 * the button away from anything that could not possibly be posted.
 */
export function publishTarget(
  review: Review,
  publication: Publication | undefined,
): PublishTarget | undefined {
  const confirmation = publication?.confirmation
  if (!publication || !confirmation) {
    return undefined
  }
  if (!review.preview || review.phase !== 'completed' || !review.result?.complete) {
    return undefined
  }
  if (review.pr.draft || review.pr.fork) {
    return undefined
  }
  return {
    confirmation,
    comments: publication.comments.length,
    passes: spansPasses(publication) ? publication.passes : undefined,
    description: hasDescription(publication),
  }
}

/** True when the plan is the aggregate of a finished series rather than a single pass. */
export const spansPasses = (publication: Pick<Publication, 'passes'> | undefined): boolean =>
  (publication?.passes ?? 0) > 1
