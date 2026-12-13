import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, SearchIcon } from 'lucide-react'
import { FilePath, FindingCount, statusIcon } from './diff-rows'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Kbd } from './ui/kbd'
import type { DiffFile } from '../lib/diff'
import { buildFileSearch, matchFiles } from '../lib/diff-layout'
import { useHotkey } from '../lib/hotkeys'

/** Touch-sized on narrow diffs, compact once there is room for a pointer. */
export const TAP = 'size-10 @xl/diff:size-8'

/**
 * Sticky file navigation for the continuous diff: the file in view, previous/next jumps and a
 * searchable path list. Only the first few matches are rendered, so hundreds of files cost the
 * same as a handful. `{` and `}` jump between files and `f` opens the filter.
 */
export function DiffFilePicker({
  files,
  current: selected,
  anchored,
  onSelect,
}: {
  files: ReadonlyArray<DiffFile>
  /** The file under the toolbar. */
  current: number
  /** Findings anchored in each file, by file index. */
  anchored: ReadonlyMap<number, number>
  onSelect: (index: number) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const listId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  const search = useMemo(() => buildFileSearch(files), [files])
  const { indexes, total } = useMemo(() => matchFiles(search, query), [search, query])
  const activeRow = Math.min(active, Math.max(0, indexes.length - 1))

  const openPicker = () => {
    setQuery('')
    setActive(0)
    setOpen(true)
  }
  const step = (delta: 1 | -1) => {
    const next = selected + delta
    if (next >= 0 && next < files.length) {
      onSelect(next)
    }
  }
  useHotkey('}', () => step(1))
  useHotkey('{', () => step(-1))
  useHotkey('f', (e) => {
    e.preventDefault()
    openPicker()
  })

  useEffect(() => {
    if (open) {
      inputRef.current?.focus()
    }
  }, [open])
  useEffect(() => {
    if (open) {
      listRef.current
        ?.querySelector('[aria-selected="true"]')
        ?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [open, activeRow, indexes])

  const choose = (index: number) => {
    onSelect(index)
    setOpen(false)
    triggerRef.current?.focus()
  }
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const n = indexes.length
      if (n > 0) {
        setActive((activeRow + (e.key === 'ArrowDown' ? 1 : -1) + n) % n)
      }
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const index = indexes.at(activeRow)
      if (index !== undefined) {
        choose(index)
      }
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
    }
  }

  const optionId = (index: number) => `${listId}-${index}`

  return (
    // `contents`: the nav joins the toolbar's own row, and the open list anchors to the toolbar.
    <div
      className="contents"
      onBlur={(e) => {
        // Leaving the whole control (not moving between its parts) closes the list.
        if (open && !e.currentTarget.contains(e.relatedTarget)) {
          setOpen(false)
        }
      }}
    >
      <nav
        aria-label="Files in this diff"
        data-diff-nav="files"
        className="flex min-w-[12rem] flex-1 items-center gap-0.5"
      >
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Previous file"
          className={TAP}
          title="Previous file ({)"
          data-diff-nav-prev=""
          disabled={selected <= 0}
          onClick={() => step(-1)}
        >
          <ChevronLeftIcon aria-hidden />
        </Button>
        <button
          ref={triggerRef}
          type="button"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          title={`${files[selected]?.path ?? ''} (f to search files)`}
          data-diff-file-picker=""
          onClick={() => (open ? setOpen(false) : openPicker())}
          className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-md border border-border bg-background px-2.5 text-left text-[0.8rem] outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 aria-expanded:bg-muted @xl/diff:h-8 @xl/diff:text-[0.76rem]"
        >
          <SearchIcon
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground @max-md/diff:hidden"
          />
          <span className="flex min-w-0 flex-1" data-diff-current-file="">
            <FilePath path={files[selected]?.path ?? ''} nameOnly />
          </span>
          <span className="tnum shrink-0 text-muted-foreground">
            {selected + 1} / {files.length}
          </span>
          <Kbd className="hidden @md/diff:inline-flex">F</Kbd>
          <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Next file"
          className={TAP}
          title="Next file (})"
          data-diff-nav-next=""
          disabled={selected >= files.length - 1}
          onClick={() => step(1)}
        >
          <ChevronRightIcon aria-hidden />
        </Button>
      </nav>
      {open && (
        <div
          data-diff-file-list=""
          className="absolute inset-x-0 top-full z-30 border-b border-border bg-popover text-popover-foreground shadow-md"
        >
          <div className="px-2 py-2 @lg/diff:px-4">
            <Input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-label="Filter files by path"
              aria-expanded
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={indexes.length ? optionId(indexes[activeRow]) : undefined}
              placeholder="Filter files by path…"
              autoComplete="off"
              spellCheck={false}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setActive(0)
              }}
              onKeyDown={onKeyDown}
              className="font-mono text-[0.78rem]"
            />
          </div>
          {/* Keep focus in the input while the list is pressed or scrolled. */}
          <div onMouseDown={(e) => e.preventDefault()}>
            <ul
              ref={listRef}
              id={listId}
              role="listbox"
              aria-label="Matching files"
              className="max-h-[50vh] overflow-y-auto px-2 pb-1"
            >
              {indexes.map((index, row) => {
                const f = files[index]
                const count = anchored.get(index)
                return (
                  <li
                    key={index}
                    id={optionId(index)}
                    role="option"
                    aria-selected={row === activeRow}
                    aria-current={index === selected ? 'location' : undefined}
                    title={f.path}
                    data-file-index={index}
                    onClick={() => choose(index)}
                    onMouseMove={() => setActive(row)}
                    className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2 py-1 font-mono text-[0.76rem] aria-selected:bg-accent-soft aria-[current=location]:text-primary @xl/diff:min-h-8"
                  >
                    {statusIcon(f.status)}
                    <FilePath path={f.path} className="flex-1" />
                    {count !== undefined && <FindingCount count={count} />}
                    <span className="tnum shrink-0 text-success">+{f.additions}</span>
                    <span className="tnum shrink-0 text-destructive">−{f.deletions}</span>
                  </li>
                )
              })}
            </ul>
            <p
              data-diff-file-list-status=""
              aria-live="polite"
              className="border-t border-border px-3 py-1 text-[0.76rem] text-muted-foreground @lg/diff:px-5"
            >
              {total === 0
                ? `No files match “${query.trim()}”.`
                : total > indexes.length
                  ? `Showing ${indexes.length} of ${total} ${query.trim() ? 'matching ' : ''}files. Keep typing to narrow.`
                  : `${total} ${query.trim() ? 'matching ' : ''}${total === 1 ? 'file' : 'files'}.`}
            </p>
          </div>
        </div>
      )}
    </div>
  )
}
