import { useState } from 'react'
import type { FormEvent } from 'react'
import type { Repository } from '@rook/core'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from './ui/dialog'
import { Button } from './ui/button'
import { AreaField, FormError, SubmitButton } from './form'
import type { Option } from './select-field'
import { errorMessage } from '../lib/api'
import { plural } from '../lib/format'
import { useSetBaseBranches } from '../lib/queries'

export type BranchChoice = 'repository' | 'default' | 'all' | 'custom'

export const MAX_BRANCH_PATTERNS = 32
export const MAX_BRANCH_PATTERN_LENGTH = 256
const ALL = '.*'

export const BRANCH_CHOICES: Array<Option & { value: BranchChoice }> = [
  { value: 'repository', label: 'Follow repository rules' },
  { value: 'default', label: 'Default branch only' },
  { value: 'all', label: 'All branches' },
  { value: 'custom', label: 'Default branch and patterns' },
]

export const BRANCH_NOTES: Record<BranchChoice, string> = {
  repository: 'Always includes the default branch.',
  default: 'Only pull requests into the default branch.',
  all: 'Every pull request, whatever branch it targets.',
  custom: 'One regular expression per line. The default branch is always included.',
}

/** Absent follows the repository's rules; `[]` is the default branch alone; `['.*']` is everything. */
export function branchChoice(baseBranches: ReadonlyArray<string> | undefined): BranchChoice {
  if (!baseBranches) {
    return 'repository'
  }
  if (baseBranches.length === 0) {
    return 'default'
  }
  return baseBranches.length === 1 && baseBranches[0] === ALL ? 'all' : 'custom'
}

/** The stored list for a choice without patterns: `null` clears the override. */
export function branchesFor(choice: Exclude<BranchChoice, 'custom'>): Array<string> | null {
  switch (choice) {
    case 'repository':
      return null
    case 'default':
      return []
    default:
      return [ALL]
  }
}

/** The custom patterns in a few words. */
export const patternSummary = (baseBranches: ReadonlyArray<string> | undefined) =>
  plural(baseBranches?.length ?? 0, 'pattern')

interface ParsedBranches {
  patterns: Array<string>
  error?: string
}

/** One regular expression per line. Blank lines and repeats are dropped; order is kept. */
export function parseBranchPatterns(text: string): ParsedBranches {
  const patterns: Array<string> = []
  const seen = new Set<string>()
  let error: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const pattern = line.trim()
    if (!pattern || seen.has(pattern)) {
      continue
    }
    seen.add(pattern)
    if (pattern.length > MAX_BRANCH_PATTERN_LENGTH) {
      error ??= `Keep each pattern under ${MAX_BRANCH_PATTERN_LENGTH + 1} characters.`
      continue
    }
    patterns.push(pattern)
  }
  if (!error && patterns.length > MAX_BRANCH_PATTERNS) {
    error = `Use at most ${MAX_BRANCH_PATTERNS} patterns.`
  }
  return { patterns, error }
}

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((x, i) => x === b[i])

/** Editor for the branch patterns added to the default branch. The form remounts on every open. */
export function BranchPatternsDialog({
  repo,
  open,
  onOpenChange,
}: {
  repo: Pick<Repository, 'id' | 'fullName' | 'baseBranches'>
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <BranchPatternsForm repo={repo} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

function BranchPatternsForm({
  repo,
  onClose,
}: {
  repo: Pick<Repository, 'id' | 'fullName' | 'baseBranches'>
  onClose: () => void
}) {
  const save = useSetBaseBranches()
  const saved = branchChoice(repo.baseBranches) === 'custom' ? (repo.baseBranches ?? []) : []
  const [text, setText] = useState(saved.join('\n'))
  const parsed = parseBranchPatterns(text)
  const missing = !parsed.error && parsed.patterns.length === 0
  const unchanged = saved.length > 0 && sameList(parsed.patterns, saved)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (missing || unchanged || parsed.error) {
      return
    }
    save.mutate({ id: repo.id, baseBranches: parsed.patterns }, { onSuccess: onClose })
  }

  return (
    <>
      <DialogTitle className="font-sans text-lg leading-tight font-semibold">
        Branch patterns
      </DialogTitle>
      <DialogDescription className="text-[0.88rem] leading-snug text-muted-foreground">
        <span className="font-mono [overflow-wrap:anywhere]">{repo.fullName}</span> · Automatic
        reviews pick up pull requests into the default branch and into branches that match.
      </DialogDescription>
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <AreaField
          label="Branch patterns"
          value={text}
          onChange={(e) => {
            save.reset()
            setText(e.target.value)
          }}
          rows={4}
          autoFocus
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          wrap="off"
          disabled={save.isPending}
          placeholder={'^release/.*\n^staging$'}
          error={parsed.error ?? (missing ? 'Add at least one pattern.' : undefined)}
          hint="One regular expression (RE2) per line. A pattern matches anywhere in the name, so add ^ and $ to match the whole name."
          className="[&_textarea]:font-mono [&_textarea]:text-base sm:[&_textarea]:text-[0.82rem]"
        />
        <p className="text-[0.8rem] leading-snug text-muted-foreground">
          Only automatic reviews use this. Manual reviews and explicit commands can still target
          other branches. Commands on drafts and forks stay blocked.
        </p>
        <FormError>{save.isError ? errorMessage(save.error) : undefined}</FormError>
        <DialogFooter className="flex flex-row justify-end gap-2 [&>button]:h-10 sm:[&>button]:h-9">
          <Button type="button" variant="ghost" onClick={onClose} disabled={save.isPending}>
            Cancel
          </Button>
          <SubmitButton
            pending={save.isPending}
            disabled={missing || unchanged || Boolean(parsed.error)}
          >
            Save branches
          </SubmitButton>
        </DialogFooter>
      </form>
    </>
  )
}
