import { useState } from 'react'
import type { FormEvent } from 'react'
import type { Repository } from '@rook/core'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from './ui/dialog'
import { Button } from './ui/button'
import { AreaField, FormError, SubmitButton } from './form'
import { errorMessage } from '../lib/api'
import {
  parsePathFilters,
  pathFilterList,
  pathFiltersToText,
  sameFilters,
} from '../lib/path-filters'
import { useSavePathFilters } from '../lib/queries'
import { cn } from '../lib/utils'

/** Editor for one repository's path filters. The form remounts on every open, so it starts clean. */
export function PathFiltersDialog({
  repo,
  open,
  onOpenChange,
}: {
  repo: Pick<Repository, 'id' | 'fullName' | 'pathFilters'>
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <PathFiltersForm repo={repo} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

function PathFiltersForm({
  repo,
  onClose,
}: {
  repo: Pick<Repository, 'id' | 'fullName' | 'pathFilters'>
  onClose: () => void
}) {
  const save = useSavePathFilters()
  const saved = repo.pathFilters ?? []
  const [text, setText] = useState(pathFiltersToText(saved))
  const parsed = parsePathFilters(text)
  const next = pathFilterList(parsed.rules)
  const unchanged = sameFilters(next, saved)
  const clearing = next.length === 0 && saved.length > 0

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (parsed.error || unchanged) {
      return
    }
    // An empty list is a real request: it clears this repository's overrides.
    save.mutate({ id: repo.id, pathFilters: next }, { onSuccess: onClose })
  }

  return (
    <>
      <DialogTitle className="font-sans text-lg leading-tight font-semibold">
        Path filters
      </DialogTitle>
      <DialogDescription className="text-[0.88rem] leading-snug text-muted-foreground">
        <span className="font-mono [overflow-wrap:anywhere]">{repo.fullName}</span> · One glob per
        line, written like <code>path_filters</code>. Start a line with <code>!</code> to skip
        matching paths.
      </DialogDescription>
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <AreaField
          label="Patterns"
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={6}
          autoFocus
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          wrap="off"
          disabled={save.isPending}
          placeholder={'src/**\n!**/*.snap'}
          error={parsed.error}
          hint={parsed.error ? undefined : 'Leave blank to clear these filters.'}
          className="[&_textarea]:font-mono [&_textarea]:text-base sm:[&_textarea]:text-[0.82rem]"
        />
        {parsed.rules.length > 0 && (
          <ul aria-label="Parsed rules" className="m-0 grid list-none gap-1 p-0">
            {parsed.rules.map((rule) => (
              <li key={rule.raw} className="flex min-w-0 items-baseline gap-2 text-[0.82rem]">
                <span
                  className={cn(
                    'w-14 shrink-0 text-[0.72rem] font-medium uppercase tracking-wide',
                    rule.kind === 'include' ? 'text-primary' : 'text-muted-foreground',
                  )}
                >
                  {rule.kind === 'include' ? 'Only' : 'Skip'}
                </span>
                <code className="min-w-0 font-mono text-[0.78rem] [overflow-wrap:anywhere]">
                  {rule.pattern}
                </code>
              </li>
            ))}
          </ul>
        )}
        <p className="text-[0.8rem] leading-snug text-muted-foreground">
          Built-in exclusions and <code className="font-mono text-[0.76rem]">.coderabbit.yaml</code>{' '}
          still apply. These filters can only narrow what Rook reads.
        </p>
        <FormError>{save.isError ? errorMessage(save.error) : undefined}</FormError>
        <DialogFooter className="flex flex-row justify-end gap-2 [&>button]:h-10 sm:[&>button]:h-9">
          <Button type="button" variant="ghost" onClick={onClose} disabled={save.isPending}>
            Cancel
          </Button>
          <SubmitButton pending={save.isPending} disabled={Boolean(parsed.error) || unchanged}>
            {clearing ? 'Clear filters' : 'Save filters'}
          </SubmitButton>
        </DialogFooter>
      </form>
    </>
  )
}
