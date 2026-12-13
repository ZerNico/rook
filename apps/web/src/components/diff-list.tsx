import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { Finding } from '@rook/core'
import { measureElement, useVirtualizer } from '@tanstack/react-virtual'
import type { Virtualizer } from '@tanstack/react-virtual'
import { FileHeaderRow, FindingRow, HunkRow, LineRow, NoteRow } from './diff-rows'
import type { DiffFile } from '../lib/diff'
import {
  METRICS,
  anchorKey,
  estimateItemSize,
  gutterWidth,
  hunkTokens,
  itemKey,
} from '../lib/diff-layout'
import type { DiffLayout, DiffMetrics } from '../lib/diff-layout'
import { cn } from '../lib/utils'

/**
 * A reveal request resolved to an item. `request` changes identity on every request so asking
 * for the same place again scrolls again.
 */
export interface Reveal {
  request: object
  index: number
  file: number
  align: 'start' | 'center'
}

export interface DiffListProps {
  files: ReadonlyArray<DiffFile>
  layout: DiffLayout
  byAnchor: ReadonlyMap<string, ReadonlyArray<Finding>>
  /** Findings anchored in each file, by file index, for the header badge. */
  anchoredByFile: ReadonlyArray<number>
  collapsed: ReadonlySet<number>
  onToggle: (index: number) => void
  reveal?: Reveal
  /** Item index of the line to mark, while it is marked. */
  flash: number
  wrap: boolean
  bothSides: boolean
  /** Available width for code, in columns, when wrapping; drives height estimates. */
  wrapColumns: number | undefined
  scroller: HTMLElement | null
  /** Height of the sticky toolbar that covers the top of the scroll area. */
  covered: number
  onCurrentFile: (index: number) => void
}

/**
 * After a jump the file jumped to stays current (a short last file can never reach the top)
 * until the reader scrolls by hand: wheel, touch, a press on the scrollbar or a key.
 */
const READER_INPUT = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const

function useHold(scroller: HTMLElement | null) {
  const heldRef = useRef(false)
  useEffect(() => {
    if (!scroller) {
      return
    }
    const release = () => {
      heldRef.current = false
    }
    for (const type of READER_INPUT) {
      scroller.addEventListener(type, release, { passive: true })
    }
    return () => {
      for (const type of READER_INPUT) {
        scroller.removeEventListener(type, release)
      }
    }
  }, [scroller])
  return heldRef
}

/** One item of the layout. The line mark is the only per-index state. */
function renderAt(index: number, props: DiffListProps): ReactNode {
  const item = props.layout.items[index]
  const file = props.files[item.file]
  switch (item.kind) {
    case 'file':
      return (
        <FileHeaderRow
          file={file}
          index={item.file}
          anchored={props.anchoredByFile[item.file] ?? 0}
          collapsed={props.collapsed.has(item.file)}
          onToggle={props.onToggle}
        />
      )
    case 'note':
      return <NoteRow note={item.note} />
    case 'hunk':
      return <HunkRow header={file.hunks[item.hunk].header} />
    case 'line':
      return (
        <LineRow
          path={file.path}
          line={file.hunks[item.hunk].lines[item.line]}
          tokens={hunkTokens(file, item.hunk)?.[item.line]}
          flash={index === props.flash}
          wrap={props.wrap}
          bothSides={props.bothSides}
        />
      )
    case 'finding': {
      const l = file.hunks[item.hunk].lines[item.line]
      const f = props.byAnchor.get(anchorKey(file.path, l.newNo ?? -1))?.[item.finding]
      return f ? <FindingRow finding={f} /> : null
    }
  }
}

/** The file whose rows are under the sticky toolbar, from the items' rendered positions. */
function fileAtTop(list: HTMLElement, scroller: HTMLElement, covered: number): number | undefined {
  const line = scroller.getBoundingClientRect().top + covered + 1
  let found: number | undefined
  for (const el of list.querySelectorAll<HTMLElement>('[data-diff-file-header]')) {
    if (el.getBoundingClientRect().top > line) {
      break
    }
    found = Number(el.dataset.fileIndex)
  }
  return found
}

/** Every row in the DOM, for diffs small enough that this is the simplest correct thing. */
export function PlainList(props: DiffListProps) {
  const { layout, reveal, scroller, covered, onCurrentFile } = props
  const listRef = useRef<HTMLDivElement>(null)
  const heldRef = useHold(scroller)
  const handled = useRef<object | undefined>(undefined)

  useEffect(() => {
    const list = listRef.current
    if (!reveal || !list || handled.current === reveal.request) {
      return
    }
    handled.current = reveal.request
    heldRef.current = true
    onCurrentFile(reveal.file)
    const el = list.querySelector(`[data-index="${reveal.index}"]`)
    el?.scrollIntoView({ block: reveal.align, behavior: 'auto' })
  }, [reveal, onCurrentFile, heldRef])

  useEffect(() => {
    const list = listRef.current
    if (!scroller || !list) {
      return
    }
    let frame = 0
    const update = () => {
      frame = 0
      if (!scroller.clientHeight || heldRef.current) {
        return
      }
      const file = fileAtTop(list, scroller, covered)
      if (file !== undefined) {
        onCurrentFile(file)
      }
    }
    const onScroll = () => {
      frame ||= requestAnimationFrame(update)
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', onScroll)
      cancelAnimationFrame(frame)
    }
  }, [scroller, covered, onCurrentFile, heldRef])

  return (
    <div ref={listRef} data-diff-list="">
      {layout.items.map((item, index) => (
        <div
          key={itemKey(item)}
          data-index={index}
          style={item.kind === 'file' ? { scrollMarginTop: covered } : undefined}
        >
          {renderAt(index, props)}
        </div>
      ))}
    </div>
  )
}

/** Measures a size and keeps the estimate when there is nothing to measure (a hidden tab). */
function measureOrEstimate(
  el: HTMLDivElement,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<HTMLElement, HTMLDivElement>,
): number {
  const size = measureElement(el, entry, instance)
  return size > 0 ? size : instance.options.estimateSize(instance.indexFromElement(el))
}

/**
 * Only the rows near the visible area are in the DOM; everything else is a measured or estimated
 * height. The list scrolls with the page's own scroll area (`scroller`), offset by where it
 * starts inside it, so the toolbar and the rows scroll as one document.
 */
export function VirtualList(props: DiffListProps) {
  const { files, layout, reveal, scroller, covered, onCurrentFile, wrap, wrapColumns } = props
  const items = layout.items
  const listRef = useRef<HTMLDivElement>(null)
  const [margin, setMargin] = useState<number | undefined>()
  const heldRef = useHold(scroller)

  // Where the list starts inside the scroll area. Stable while scrolling, so it is measured when
  // the scroll area or the toolbar above the list changes.
  useLayoutEffect(() => {
    const list = listRef.current
    if (!scroller || !list) {
      return
    }
    const measure = () =>
      setMargin(
        Math.round(
          list.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top +
            scroller.scrollTop,
        ),
      )
    measure()
    const ro = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    ro?.observe(scroller)
    return () => ro?.disconnect()
  }, [scroller, covered])

  const estimateSize = useCallback(
    (i: number) => estimateItemSize(files, items[i], wrap ? wrapColumns : undefined),
    [files, items, wrap, wrapColumns],
  )
  const getItemKey = useCallback((i: number) => itemKey(items[i]), [items])
  // TanStack Virtual hands back a mutable instance and re-renders this component through its own
  // onChange, so the compiler must not memoize around it; nothing memoized receives it.
  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
    count: items.length,
    getScrollElement: () => scroller,
    estimateSize,
    getItemKey,
    overscan: 12,
    scrollMargin: margin ?? 0,
    scrollPaddingStart: covered,
    measureElement: measureOrEstimate,
  })

  // Wrapping changes every height: drop the estimates and keep the row at the top where it was.
  const topRef = useRef(0)
  const wrapped = useRef(wrap)
  useEffect(() => {
    if (wrapped.current === wrap) {
      return
    }
    wrapped.current = wrap
    virtualizer.measure()
    virtualizer.scrollToIndex(topRef.current, { align: 'start' })
  }, [wrap, virtualizer])
  useEffect(() => {
    virtualizer.measure()
  }, [wrapColumns, virtualizer])

  const ready = scroller !== null && margin !== undefined
  const handled = useRef<object | undefined>(undefined)
  useEffect(() => {
    if (!reveal || !ready || handled.current === reveal.request) {
      return
    }
    handled.current = reveal.request
    heldRef.current = true
    onCurrentFile(reveal.file)
    virtualizer.scrollToIndex(reveal.index, { align: reveal.align })
  }, [reveal, ready, virtualizer, onCurrentFile, heldRef])

  // The item under the toolbar names the current file; reported once the reader scrolls.
  const offset = virtualizer.scrollOffset ?? 0
  const visibleHeight = virtualizer.scrollRect?.height ?? 0
  const top = ready ? virtualizer.getVirtualItemForOffset(offset + covered + 1) : undefined
  if (top) {
    topRef.current = top.index
  }
  const topFile = top ? items[top.index]?.file : undefined
  useEffect(() => {
    if (topFile === undefined || !visibleHeight || heldRef.current) {
      return
    }
    onCurrentFile(topFile)
  }, [topFile, offset, visibleHeight, onCurrentFile, heldRef])

  const start = margin ?? 0
  return (
    <div
      ref={listRef}
      data-diff-list=""
      data-diff-total-items={items.length}
      className="relative w-full"
      style={{ height: virtualizer.getTotalSize() }}
    >
      {virtualizer.getVirtualItems().map((vi) => (
        <div
          key={vi.key}
          data-index={vi.index}
          ref={virtualizer.measureElement}
          className="absolute top-0 left-0 w-full"
          style={{ transform: `translateY(${vi.start - start}px)` }}
        >
          {renderAt(vi.index, props)}
        </div>
      ))}
    </div>
  )
}

/**
 * The horizontally scrolling surface for the rows. Code wider than the view scrolls sideways as
 * one block (gutters and headers stay put); its own scrollbar is replaced by one pinned to the
 * bottom of the view, so it is reachable without scrolling to the end of a long diff.
 */
export function DiffCanvas({
  metrics,
  bothSides,
  wrap,
  onWidth,
  children,
}: {
  metrics: DiffMetrics
  bothSides: boolean
  wrap: boolean
  onWidth: (width: number) => void
  children: ReactNode
}) {
  const mainRef = useRef<HTMLDivElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const [view, setView] = useState(0)
  const [scrollWidth, setScrollWidth] = useState(0)

  useLayoutEffect(() => {
    const main = mainRef.current
    if (!main) {
      return
    }
    const measure = () => {
      setView(main.clientWidth)
      onWidth(main.clientWidth)
      setScrollWidth(main.scrollWidth)
    }
    measure()
    const ro = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    ro?.observe(main)
    if (main.firstElementChild) {
      ro?.observe(main.firstElementChild)
    }
    return () => ro?.disconnect()
  }, [onWidth, wrap, metrics, bothSides])

  const overflowing = !wrap && view > 0 && scrollWidth > view + 1
  const style = useMemo(() => {
    const columns = bothSides ? 2 : 1
    return {
      '--diff-num': `calc(${metrics.digits}ch + 0.75rem)`,
      '--diff-gutter': `calc(var(--diff-num) * ${columns} + 1rem)`,
      '--diff-view': view > 0 ? `${view}px` : '100%',
      // Gutter, the widest line and the code cell's padding.
      width: wrap
        ? '100%'
        : `max(100%, calc(var(--diff-gutter) + ${metrics.maxColumns}ch + 1.5rem))`,
    } as CSSProperties
  }, [metrics, bothSides, view, wrap])

  return (
    <>
      <div
        ref={mainRef}
        data-diff-hscroll=""
        {...(overflowing ? { tabIndex: 0, role: 'region', 'aria-label': 'Diff code' } : {})}
        onScroll={(e) => {
          const bar = barRef.current
          if (bar && bar.scrollLeft !== e.currentTarget.scrollLeft) {
            bar.scrollLeft = e.currentTarget.scrollLeft
          }
        }}
        className={cn(
          'overflow-x-auto overflow-y-hidden border-b border-border outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset',
          '[scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        )}
      >
        <div className="font-mono text-[0.75rem]" style={style}>
          {children}
        </div>
      </div>
      {overflowing && (
        <div
          ref={barRef}
          data-diff-hscrollbar=""
          aria-hidden
          onScroll={(e) => {
            const main = mainRef.current
            if (main && main.scrollLeft !== e.currentTarget.scrollLeft) {
              main.scrollLeft = e.currentTarget.scrollLeft
            }
          }}
          className="sticky bottom-0 z-10 overflow-x-auto overflow-y-hidden border-t border-border bg-background/85 backdrop-blur"
        >
          <div className="h-px" style={{ width: scrollWidth }} />
        </div>
      )}
    </>
  )
}

/** Columns of code that fit beside the gutter, for estimating wrapped heights. */
export function columnsFor(width: number, digits: number, bothSides: boolean): number | undefined {
  if (width <= 0) {
    return undefined
  }
  return Math.max(16, Math.floor((width - gutterWidth(digits, bothSides) - 22) / METRICS.char))
}
