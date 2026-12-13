import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Finding } from '@rook/core'
import { ChevronDownIcon, ChevronUpIcon } from 'lucide-react'
import { DiffFilePicker, TAP } from './diff-file-picker'
import { DiffCanvas, PlainList, VirtualList, columnsFor } from './diff-list'
import type { DiffListProps, Reveal } from './diff-list'
import { Button } from './ui/button'
import { Switch } from './ui/switch'
import { findingAnchors } from '../lib/diff'
import type { DiffFile } from '../lib/diff'
import {
  anchorKey,
  buildLayout,
  diffMetrics,
  indexByPath,
  initiallyCollapsed,
  isLargeDiff,
  lineItemIndex,
  nextAnchor,
  resolveFileIndex,
} from '../lib/diff-layout'
import { useHotkey } from '../lib/hotkeys'
import { useMediaQuery } from '../lib/media'
import { sortFindings } from '../lib/review'
import { cn } from '../lib/utils'

/** Below this container width the diff wraps by default. */
const WRAP_UNDER = 640
/** Below this container width only the new-side line number is shown. */
const ONE_NUMBER_UNDER = 480
const FLASH_MS = 2600

export interface DiffFocus {
  path: string
  line: number
  /** Changes on each request so repeating the same target scrolls again. */
  nonce?: number
}

/**
 * Where the view should reveal: a line within a file, or just the top of a file. `index` pins
 * the file when a path appears more than once. Each request is a new object, so asking for the
 * same place again reveals it again.
 */
interface Target {
  path: string
  line?: number
  index?: number
}

/** The nearest ancestor that scrolls vertically; the diff scrolls with it as one document. */
function scrollParent(from: HTMLElement | null): HTMLElement | null {
  for (let el = from; el && el !== document.body && el !== document.documentElement;) {
    const { overflowY } = getComputedStyle(el)
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return el
    }
    el = el.parentElement
  }
  return null
}

/**
 * The whole pull request as one continuous, scrollable diff. A small diff renders every row; a
 * large one (hundreds of files, tens of thousands of rows) renders only the rows near the view,
 * with the same rows, navigation and deep links. The sticky toolbar names the file in view and
 * jumps between files and findings.
 */
export function DiffView({
  files,
  findings,
  focus,
  loading,
}: {
  files: Array<DiffFile>
  findings: Array<Finding>
  focus?: DiffFocus
  loading?: boolean
}) {
  const sorted = useMemo(() => sortFindings(findings), [findings])
  const byAnchor = useMemo(() => {
    const m = new Map<string, Array<Finding>>()
    for (const f of sorted) {
      const k = anchorKey(f.path, f.line)
      m.set(k, [...(m.get(k) ?? []), f])
    }
    return m
  }, [sorted])
  const anchors = useMemo(() => findingAnchors(files, sorted), [files, sorted])
  const pathIndex = useMemo(() => indexByPath(files), [files])
  const anchorFiles = useMemo(
    () => anchors.map((a) => resolveFileIndex(files, pathIndex, a.path, a.line)),
    [anchors, files, pathIndex],
  )
  const anchoredByFile = useMemo(() => {
    const counts = files.map(() => 0)
    for (const i of anchorFiles) {
      if (i >= 0) {
        counts[i] += 1
      }
    }
    return counts
  }, [files, anchorFiles])
  const anchoredMap = useMemo(
    () => new Map(anchoredByFile.flatMap((n, i) => (n > 0 ? [[i, n] as const] : []))),
    [anchoredByFile],
  )
  const large = useMemo(() => isLargeDiff(files), [files])
  const metrics = useMemo(() => diffMetrics(files), [files])

  // Layout follows the space the diff has, not the screen: the review pane is often narrow.
  const [width, setWidth] = useState(0)
  const wideScreen = useMediaQuery('(min-width: 640px)')
  const roomy = width > 0 ? width >= WRAP_UNDER : wideScreen
  const bothSides = width > 0 ? width >= ONE_NUMBER_UNDER : wideScreen
  const [userWrap, setUserWrap] = useState<boolean | undefined>()
  const wrap = userWrap ?? !roomy

  // A navigation made inside the view overrides the incoming focus until a new focus arrives or
  // the diff itself is replaced.
  const [nav, setNav] = useState<
    { base: DiffFocus | undefined; files: Array<DiffFile>; target: Target } | undefined
  >()
  const target: Target | undefined =
    nav && nav.base === focus && nav.files === files ? nav.target : focus
  const targetFile = useMemo(
    () =>
      target ? (target.index ?? resolveFileIndex(files, pathIndex, target.path, target.line)) : -1,
    [target, files, pathIndex],
  )

  // Collapsed files, reset with the diff. A file a navigation points at is opened.
  const [fold, setFold] = useState(() => ({ files, set: initiallyCollapsed(files, large) }))
  const collapsed = useMemo(
    () => (fold.files === files ? fold.set : initiallyCollapsed(files, large)),
    [fold, files, large],
  )
  const [opened, setOpened] = useState<Target | undefined>()
  if (opened !== target) {
    setOpened(target)
    if (targetFile >= 0 && collapsed.has(targetFile)) {
      const next = new Set(collapsed)
      next.delete(targetFile)
      setFold({ files, set: next })
    }
  }
  const toggle = useCallback(
    (index: number) =>
      setFold((prev) => {
        const base = prev.files === files ? prev.set : initiallyCollapsed(files, large)
        const next = new Set(base)
        if (!next.delete(index)) {
          next.add(index)
        }
        return { files, set: next }
      }),
    [files, large],
  )

  const layout = useMemo(
    () => buildLayout(files, collapsed, byAnchor),
    [files, collapsed, byAnchor],
  )

  // The item a target resolves to. The list scrolls once per request, so re-laying out (a file
  // folded elsewhere) never scrolls again.
  const lineIndex = useMemo(
    () =>
      target?.line !== undefined && targetFile >= 0
        ? lineItemIndex(files, layout, targetFile, target.line)
        : -1,
    [target, targetFile, files, layout],
  )
  const reveal = useMemo<Reveal | undefined>(() => {
    if (!target || targetFile < 0) {
      return undefined
    }
    return lineIndex >= 0
      ? { request: target, index: lineIndex, file: targetFile, align: 'center' }
      : { request: target, index: layout.fileStart[targetFile], file: targetFile, align: 'start' }
  }, [target, targetFile, lineIndex, layout])

  // The targeted line is marked for a moment; only a target schedules a timer.
  const [cleared, setCleared] = useState<Target | undefined>()
  useEffect(() => {
    if (!target) {
      return
    }
    const t = setTimeout(() => setCleared(target), FLASH_MS)
    return () => clearTimeout(t)
  }, [target])
  const flash = target && cleared !== target ? lineIndex : -1

  // The file under the toolbar, reported by the list as the reader scrolls.
  const [currentState, setCurrentState] = useState({ files, index: 0 })
  const currentFile =
    currentState.files === files ? Math.min(currentState.index, files.length - 1) : 0
  const onCurrentFile = useCallback(
    (index: number) =>
      setCurrentState((prev) =>
        prev.files === files && prev.index === index ? prev : { files, index },
      ),
    [files],
  )

  const [announcement, setAnnouncement] = useState('')
  const current =
    target?.line === undefined
      ? -1
      : anchors.findIndex(
          (a, i) =>
            a.path === target.path &&
            a.line === target.line &&
            (target.index === undefined || anchorFiles[i] === target.index),
        )
  const step = (delta: 1 | -1) => {
    const index = nextAnchor(anchorFiles, current, currentFile, delta)
    const a = anchors[index]
    if (!a) {
      return
    }
    setNav({
      base: focus,
      files,
      target: { path: a.path, line: a.line, index: anchorFiles[index] },
    })
    setAnnouncement(
      `Finding ${index + 1} of ${anchors.length}: ${a.title}, ${a.path} line ${a.line}`,
    )
  }
  useHotkey(']', () => step(1), anchors.length > 0)
  useHotkey('[', () => step(-1), anchors.length > 0)

  const selectFile = (index: number) => {
    const f = files[index]
    if (!f) {
      return
    }
    setNav({ base: focus, files, target: { path: f.path, index } })
    setAnnouncement(`File ${index + 1} of ${files.length}: ${f.path}`)
  }

  // The scroll area the diff lives in, and the toolbar height that covers its top.
  const rootRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const [scroller, setScroller] = useState<HTMLElement | null>(null)
  const [selfScroll, setSelfScroll] = useState(false)
  const [covered, setCovered] = useState(0)
  const hasFiles = files.length > 0
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) {
      return
    }
    const found = scrollParent(root.parentElement)
    setSelfScroll(!found)
    setScroller(found ?? root)
  }, [hasFiles])
  useLayoutEffect(() => {
    const bar = toolbarRef.current
    if (!bar) {
      return
    }
    const measure = () => setCovered(bar.offsetHeight)
    measure()
    const ro = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    ro?.observe(bar)
    return () => ro?.disconnect()
  }, [hasFiles])

  if (!hasFiles) {
    return (
      <div className="px-6 py-16 text-center text-sm text-muted-foreground">
        {loading ? 'Loading diff…' : 'No diff is available for this review yet.'}
      </div>
    )
  }

  const listProps: DiffListProps = {
    files,
    layout,
    byAnchor,
    anchoredByFile,
    collapsed,
    onToggle: toggle,
    reveal,
    flash,
    wrap,
    bothSides,
    wrapColumns: wrap ? columnsFor(width, metrics.digits, bothSides) : undefined,
    scroller,
    covered,
    onCurrentFile,
  }

  return (
    <div
      ref={rootRef}
      data-diff-view=""
      data-diff-mode={large ? 'virtual' : 'plain'}
      className={cn('@container/diff pb-10', selfScroll && 'max-h-dvh overflow-y-auto')}
    >
      <div
        ref={toolbarRef}
        data-diff-toolbar=""
        className="sticky top-0 z-20 border-b border-border bg-background/92 backdrop-blur"
      >
        {/* One row when there is room; otherwise the finding pager drops to a second row. The
            counts and +/- totals live in the review header, so only controls are repeated here. */}
        <div className="flex flex-wrap items-center justify-between gap-x-1 gap-y-0.5 px-2 py-1 text-[0.8rem] @lg/diff:px-4">
          {files.length > 1 && (
            <DiffFilePicker
              files={files}
              current={currentFile}
              anchored={anchoredMap}
              onSelect={selectFile}
            />
          )}
          <label
            title="Wrap long lines"
            className="flex size-10 shrink-0 cursor-pointer items-center justify-center gap-1.5 text-muted-foreground @md/diff:w-auto @md/diff:px-2 @xl/diff:h-8"
          >
            <Switch size="sm" checked={wrap} onCheckedChange={(v) => setUserWrap(Boolean(v))} />
            <span className="@max-md/diff:sr-only">Wrap</span>
          </label>
          {anchors.length > 0 && (
            <div role="group" aria-label="Findings in this diff" className="flex items-center">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Previous finding"
                title="Previous finding ([)"
                className={TAP}
                onClick={() => step(-1)}
              >
                <ChevronUpIcon aria-hidden />
              </Button>
              <span className="tnum min-w-[3.25rem] text-center text-muted-foreground">
                {current >= 0
                  ? `${current + 1} / ${anchors.length}`
                  : `${anchors.length} ${anchors.length === 1 ? 'finding' : 'findings'}`}
              </span>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Next finding"
                title="Next finding (])"
                className={TAP}
                onClick={() => step(1)}
              >
                <ChevronDownIcon aria-hidden />
              </Button>
            </div>
          )}
        </div>
      </div>
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
      <DiffCanvas metrics={metrics} bothSides={bothSides} wrap={wrap} onWidth={setWidth}>
        {large ? <VirtualList {...listProps} /> : <PlainList {...listProps} />}
      </DiffCanvas>
    </div>
  )
}
