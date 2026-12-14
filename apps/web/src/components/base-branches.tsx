import { useState } from 'react'
import type { FormEvent } from 'react'
import type { Repository } from '@rook/core'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from './ui/dialog'
import { Button } from './ui/button'
import { AreaField, FormError, SubmitButton } from './form'
import { SelectField } from './select-field'
import type { Option } from './select-field'
import { errorMessage } from '../lib/api'
import { plural } from '../lib/format'
import { useSetBaseBranches } from '../lib/queries'

export type BranchChoice = 'yaml' | 'default' | 'all' | 'custom'

export const MAX_BRANCH_PATTERNS = 32
export const MAX_BRANCH_PATTERN_LENGTH = 256
const ALL = '.*'

const CHOICES: Array<Option & { value: BranchChoice }> = [
  { value: 'yaml', label: 'Follow .coderabbit.yaml' },
  { value: 'default', label: 'Default branch only' },
  { value: 'all', label: 'All branches' },
  { value: 'custom', label: 'Default branch and patterns' },
]

const CHOICE_NOTES: Record<BranchChoice, string> = {
  yaml: 'Uses base_branches from .coderabbit.yaml. If it has none, only the default branch.',
  default: 'Ignores base_branches in .coderabbit.yaml.',
  all: 'Every pull request, whatever branch it targets.',
  custom: 'Replaces base_branches in .coderabbit.yaml. The default branch is always included.',
}

/** Absent follows `.coderabbit.yaml`; `[]` is the default branch alone; `['.*']` is everything. */
export function branchChoice(baseBranches: ReadonlyArray<string> | undefined): BranchChoice {
  if (!baseBranches) {
    return 'yaml'
  }
  if (baseBranches.length === 0) {
    return 'default'
  }
  return baseBranches.length === 1 && baseBranches[0] === ALL ? 'all' : 'custom'
}

/** The current choice in a few words, for the repository row. */
export function branchSummary(baseBranches: ReadonlyArray<string> | undefined): string {
  switch (branchChoice(baseBranches)) {
    case 'yaml':
      return 'Default branch + .coderabbit.yaml'
    case 'default':
      return 'Default branch only'
    case 'all':
      return 'All branches'
    default:
      return `Default branch + ${plural(baseBranches?.length ?? 0, 'pattern')}`
  }
}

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

/** What to send for a choice: `null` clears the override. Undefined means it cannot be saved yet. */
function branchesFor(
  choice: BranchChoice,
  patterns: Array<string>,
): Array<string> | null | undefined {
  switch (choice) {
    case 'yaml':
      return null
    case 'default':
      return []
    case 'all':
      return [ALL]
    default:
      return patterns.length > 0 ? patterns : undefined
  }
}

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((x, i) => x === b[i])

/** Editor for the target branches automatic reviews follow. The form remounts on every open. */
export function BaseBranchesDialog({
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
        <BaseBranchesForm repo={repo} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

function BaseBranchesForm({
  repo,
  onClose,
}: {
  repo: Pick<Repository, 'id' | 'fullName' | 'baseBranches'>
  onClose: () => void
}) {
  const save = useSetBaseBranches()
  const saved = repo.baseBranches
  const [choice, setChoice] = useState<BranchChoice>(branchChoice(saved))
  const [text, setText] = useState(branchChoice(saved) === 'custom' ? (saved ?? []).join('\n') : '')
  const parsed = parseBranchPatterns(text)
  const custom = choice === 'custom'
  const next = branchesFor(choice, parsed.patterns)
  const missing = custom && !parsed.error && parsed.patterns.length === 0
  const unchanged =
    next === undefined
      ? false
      : next === null
        ? saved === undefined
        : saved !== undefined && sameList(next, saved)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (next === undefined || unchanged || (custom && parsed.error)) {
      return
    }
    save.mutate({ id: repo.id, baseBranches: next }, { onSuccess: onClose })
  }

  return (
    <>
      <DialogTitle className="font-sans text-lg leading-tight font-semibold">
        Target branches
      </DialogTitle>
      <DialogDescription className="text-[0.88rem] leading-snug text-muted-foreground">
        <span className="font-mono [overflow-wrap:anywhere]">{repo.fullName}</span> · Automatic
        reviews only pick up pull requests that merge into these branches.
      </DialogDescription>
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <SelectField
          label="Follow"
          value={choice}
          onValueChange={(v) => {
            const picked = CHOICES.find((c) => c.value === v)
            if (picked) {
              save.reset()
              setChoice(picked.value)
            }
          }}
          options={CHOICES}
          disabled={save.isPending}
          hint={CHOICE_NOTES[choice]}
        />
        {custom && (
          <AreaField
            label="Branch patterns"
            value={text}
            onChange={(e) => setText(e.target.value)}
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
        )}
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
            disabled={next === undefined || unchanged || Boolean(custom && parsed.error)}
          >
            Save branches
          </SubmitButton>
        </DialogFooter>
      </form>
    </>
  )
}
