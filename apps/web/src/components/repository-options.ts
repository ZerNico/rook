import type { RepositoryDefaults } from '@rook/core'

export type Mode = RepositoryDefaults['mode']
export type Summary = 'comment' | 'description' | 'disabled'

export const MODES: Array<{ value: Mode; label: string }> = [
  { value: 'manual', label: 'Manual only' },
  { value: 'private', label: 'Automatic · Private' },
  { value: 'publish', label: 'Automatic · Publish to GitHub' },
]

export const SUMMARIES: Array<{ value: Summary; label: string }> = [
  { value: 'comment', label: 'Walkthrough comment' },
  { value: 'description', label: 'PR description' },
  { value: 'disabled', label: 'Disabled' },
]

export const SUMMARY_NOTES: Record<Summary, string> = {
  comment: 'Rook keeps one comment up to date.',
  description: 'Rook edits only its own section of the description.',
  disabled: 'No summary. Inline comments still post.',
}
