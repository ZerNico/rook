// How many of the comments Rook posted were later verified as fixed. Pure, from saved reviews.
import type { ArchivePage, ReviewResult } from '@rook/core'
import { FollowUp } from '@rook/core/schemas'
import { Option, Schema } from 'effect'
import type { PostedFinding } from './db/schema'
import { titleKey } from './host-actions'

/** Days of published reviews the numbers cover. Old enough to matter, new enough to show a change. */
export const FIX_DAYS = 90

export interface PublishedReview {
  number: number
  inline: ReadonlyArray<PostedFinding> | null
  followUp: ReadonlyArray<
    Pick<NonNullable<ReviewResult['followUp']>['findings'][number], 'path' | 'title' | 'status'>
  > | null
}

const decodeFollowUp = Schema.decodeUnknownOption(Schema.fromJsonString(FollowUp.fields.findings))
/** The follow-up entries of a saved result. Unreadable ones count as none. */
export const readFollowUp = (text: unknown): PublishedReview['followUp'] =>
  Option.getOrNull(decodeFollowUp(text))

/**
 * Count each comment once per pull request, whatever line it moved to. The latest review that
 * mentions it decides. Only a verified fix counts as fixed, so the share is a lower bound: a fix
 * in a last push that Rook could not recheck stays unknown. `reviews` run oldest first.
 */
export const fixCounts = (
  reviews: ReadonlyArray<PublishedReview>,
): Omit<NonNullable<ArchivePage['fixes']>, 'days'> => {
  const posted = new Map<string, 'fixed' | 'open' | 'unknown'>()
  for (const { number, inline, followUp } of reviews) {
    const key = (f: { path: string; title: string }) => `${number}\0${titleKey(f)}`
    for (const f of followUp ?? []) {
      if (posted.has(key(f))) {
        // Two findings in one file can share a title. Then the comment is fixed once both are.
        const statuses = (followUp ?? []).flatMap((x) => (key(x) === key(f) ? [x.status] : []))
        posted.set(
          key(f),
          statuses.includes('still-present')
            ? 'open'
            : statuses.every((s) => s === 'addressed')
              ? 'fixed'
              : 'unknown',
        )
      }
    }
    for (const f of inline ?? []) {
      if (!posted.has(key(f))) {
        posted.set(key(f), 'unknown')
      }
    }
  }
  const states = [...posted.values()]
  return {
    posted: states.length,
    fixed: states.filter((s) => s === 'fixed').length,
    open: states.filter((s) => s === 'open').length,
  }
}
