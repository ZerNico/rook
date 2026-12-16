import type { RepositoryDefaults } from '@rook/core'

export type Mode = RepositoryDefaults['mode']
export type Summary = 'comment' | 'description' | 'disabled'

export const MODES: Array<{ value: Mode; label: string }> = [
  { value: 'manual', label: 'Manual only' },
  { value: 'private', label: 'Automatic · Private' },
  { value: 'publish', label: 'Automatic · Publish to GitHub' },
]

/** The mode in the fewest words, for lists and the defaults line. */
export const MODE_SHORT: Record<Mode, string> = {
  manual: 'Manual',
  private: 'Automatic · Private',
  publish: 'Automatic · Publish to GitHub',
}

export const SUMMARIES: Array<{ value: Summary; label: string }> = [
  { value: 'comment', label: 'Walkthrough comment' },
  { value: 'description', label: 'PR description' },
  { value: 'disabled', label: 'No summary' },
]

export const SUMMARY_NOTES: Record<Summary, string> = {
  comment: 'Rook keeps one comment up to date.',
  description: 'Rook edits only its own section of the description.',
  disabled: 'Inline comments can still be posted.',
}

/** Where the summary goes, as a phrase for the defaults line. */
export const SUMMARY_SHORT: Record<Summary, string> = {
  comment: 'Summary in walkthrough comment',
  description: 'Summary in PR description',
  disabled: 'No summary',
}

/** The mode a repository is in. Posting never counts without automatic reviews. */
export const modeOf = (repo: { enabled: boolean; publish: boolean }): Mode =>
  !repo.enabled ? 'manual' : repo.publish ? 'publish' : 'private'

/** Legacy and explicitly comment-only repositories omit descriptionSummary. */
export const summaryOf = (repo: {
  summaryDisabled?: boolean
  descriptionSummary?: boolean
}): Summary =>
  repo.summaryDisabled ? 'disabled' : repo.descriptionSummary === true ? 'description' : 'comment'
