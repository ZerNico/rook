import { useState } from 'react'
import type { FormEvent } from 'react'
import type { Repository } from '@rook/core'
import { PlusIcon } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from './ui/dialog'
import { Button } from './ui/button'
import { AreaField, FormError, SubmitButton } from './form'
import { errorMessage } from '../lib/api'
import { plural } from '../lib/format'
import { useSetSkipRules } from '../lib/queries'

type SkipRepo = Pick<Repository, 'id' | 'fullName' | 'skipAuthors' | 'skipTitleKeywords'>

export const MAX_SKIP_ENTRIES = 100
const MAX_ENTRY_LENGTH = 256
/** Release Please and most workflow bots open pull requests as this user. */
export const ACTIONS_BOT = 'github-actions[bot]'

/** The current rules in a few words, for the repository settings. */
export function skipSummary(repo: Pick<Repository, 'skipAuthors' | 'skipTitleKeywords'>): string {
  const authors = repo.skipAuthors?.length ?? 0
  const keywords = repo.skipTitleKeywords?.length ?? 0
  if (!authors && !keywords) {
    return 'Nothing skipped'
  }
  return [
    authors ? plural(authors, 'author') : '',
    keywords ? plural(keywords, 'title keyword') : '',
  ]
    .filter(Boolean)
    .join(', ')
}

interface ParsedList {
  items: Array<string>
  error?: string
}

/** One entry per line. Blank lines and repeats are dropped and order is kept. */
export function parseSkipList(text: string, kind: 'author' | 'keyword'): ParsedList {
  const items: Array<string> = []
  let error: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const item = line.trim()
    if (!item || items.includes(item)) {
      continue
    }
    if (item.length > MAX_ENTRY_LENGTH) {
      error ??= `Keep each entry under ${MAX_ENTRY_LENGTH + 1} characters.`
    } else if (kind === 'author' && /\s/.test(item)) {
      error ??= 'Put each login on its own line, without spaces.'
    }
    items.push(item)
  }
  if (!error && items.length > MAX_SKIP_ENTRIES) {
    error = `Use at most ${MAX_SKIP_ENTRIES} entries.`
  }
  return { items, ...(error ? { error } : null) }
}

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((x, i) => x === b[i])

/** Editor for the pull requests automatic reviews skip. The form remounts on every open. */
export function SkipRulesDialog({
  repo,
  open,
  onOpenChange,
}: {
  repo: SkipRepo
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <SkipRulesForm repo={repo} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

function SkipRulesForm({ repo, onClose }: { repo: SkipRepo; onClose: () => void }) {
  const save = useSetSkipRules()
  const [authorsText, setAuthorsText] = useState((repo.skipAuthors ?? []).join('\n'))
  const [keywordsText, setKeywordsText] = useState((repo.skipTitleKeywords ?? []).join('\n'))
  const authors = parseSkipList(authorsText, 'author')
  const keywords = parseSkipList(keywordsText, 'keyword')
  const invalid = Boolean(authors.error ?? keywords.error)
  const unchanged =
    sameList(authors.items, repo.skipAuthors ?? []) &&
    sameList(keywords.items, repo.skipTitleKeywords ?? [])
  const suggest = !authors.items.includes(ACTIONS_BOT)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (invalid || unchanged) {
      return
    }
    save.mutate(
      { id: repo.id, authors: authors.items, titleKeywords: keywords.items },
      { onSuccess: onClose },
    )
  }

  return (
    <>
      <DialogTitle className="font-sans text-lg leading-tight font-semibold">
        Skip pull requests
      </DialogTitle>
      <DialogDescription className="text-[0.88rem] leading-snug text-muted-foreground">
        <span className="font-mono [overflow-wrap:anywhere]">{repo.fullName}</span> · Automatic
        reviews leave these pull requests alone.
      </DialogDescription>
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <div className="space-y-2">
          <AreaField
            label="Authors"
            value={authorsText}
            onChange={(e) => {
              save.reset()
              setAuthorsText(e.target.value)
            }}
            rows={3}
            autoFocus
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            wrap="off"
            disabled={save.isPending}
            placeholder={'dependabot[bot]\nrenovate[bot]'}
            error={authors.error}
            hint="One GitHub login per line. Matches the exact login, including upper and lower case."
            className="[&_textarea]:font-mono [&_textarea]:text-base sm:[&_textarea]:text-[0.82rem]"
          />
          {suggest && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1 rounded-full font-mono text-[0.78rem]"
              disabled={save.isPending}
              onClick={() => {
                save.reset()
                setAuthorsText((text) =>
                  [...parseSkipList(text, 'author').items, ACTIONS_BOT].join('\n'),
                )
              }}
              aria-label={`Add ${ACTIONS_BOT}, used by Release Please and other workflows`}
            >
              <PlusIcon aria-hidden className="size-3.5" />
              {ACTIONS_BOT}
            </Button>
          )}
        </div>
        <AreaField
          label="Title keywords"
          value={keywordsText}
          onChange={(e) => {
            save.reset()
            setKeywordsText(e.target.value)
          }}
          rows={3}
          autoComplete="off"
          spellCheck={false}
          wrap="off"
          disabled={save.isPending}
          placeholder={'WIP\nchore(release)'}
          error={keywords.error}
          hint="One keyword per line. Upper and lower case don’t matter, and a keyword matches whole words only."
          className="[&_textarea]:font-mono [&_textarea]:text-base sm:[&_textarea]:text-[0.82rem]"
        />
        <p className="text-[0.8rem] leading-snug text-muted-foreground">
          The repository’s own skip lists still apply. Manual reviews and review commands still work
          on skipped pull requests.
        </p>
        <FormError>{save.isError ? errorMessage(save.error) : undefined}</FormError>
        <DialogFooter className="flex flex-row justify-end gap-2 [&>button]:h-10 sm:[&>button]:h-9">
          <Button type="button" variant="ghost" onClick={onClose} disabled={save.isPending}>
            Cancel
          </Button>
          <SubmitButton pending={save.isPending} disabled={invalid || unchanged}>
            Save
          </SubmitButton>
        </DialogFooter>
      </form>
    </>
  )
}
