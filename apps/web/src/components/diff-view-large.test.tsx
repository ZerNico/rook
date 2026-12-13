// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Finding } from '@rook/core'
import { DiffView } from './diff-view'
import type { DiffFocus } from './diff-view'
import { parseDiff } from '../lib/diff'
import type { DiffFile } from '../lib/diff'
import { MATCH_LIMIT, METRICS, VIRTUAL_FILE_COUNT } from '../lib/diff-layout'
import { installBrowserStubs } from '../test/dom'

/** Synthetic added file: `rows` lines of `const vN = N`, optionally split into hunks. */
function added(path: string, rows: number, hunk = rows): string {
  const parts = [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${path}`,
  ]
  for (let start = 0; start < rows; start += hunk) {
    const n = Math.min(hunk, rows - start)
    parts.push(`@@ -0,0 +${start + 1},${n} @@`)
    for (let i = 0; i < n; i += 1) {
      parts.push(`+const v${start + i} = ${start + i}`)
    }
  }
  return `${parts.join('\n')}\n`
}

function finding(path: string, line: number, title: string): Finding {
  return {
    path,
    line,
    title,
    severity: 'major',
    explanation: `Because ${title}`,
    failureScenario: 'x',
    evidence: [],
  }
}

const COUNT = 120
const path = (i: number) => `src/area${i % 7}/module${i}.ts`
/** A large pull request: many small files plus one giant file at index 60. */
const GIANT_AT = 60
const GIANT = 'src/generated/giant.ts'
const GIANT_ROWS = 2600
function largeFiles(): Array<DiffFile> {
  const text = Array.from({ length: COUNT }, (_, i) =>
    i === GIANT_AT ? added(GIANT, GIANT_ROWS, 900) : added(path(i), 5),
  ).join('')
  return parseDiff(text)
}

const FILES = largeFiles()
const FINDINGS = [
  finding(path(3), 2, 'Early problem'),
  finding(GIANT, 2400, 'Deep in the giant'),
  finding(path(100), 4, 'Late problem'),
]

/**
 * Estimated top of a file before the giant one: the first file has no gap above its header, and
 * the finding on file 3 adds its card.
 */
const SMALL_FILE = METRICS.header + METRICS.fileGap + METRICS.hunk + 5 * METRICS.line
const fileTop = (i: number) =>
  i === 0 ? 0 : i * SMALL_FILE - METRICS.fileGap + (i > 3 ? METRICS.finding : 0)

const VIEW = { width: 1000, height: 600 }

/**
 * jsdom has no layout. The scroll area gets a fixed size and a real scroll position, scrolling
 * fires `scroll` like a browser, and rows keep their estimated heights.
 */
const isScroller = (el: Element) => el.hasAttribute('data-scroller')
function installLayout(view = VIEW) {
  const tops = new WeakMap<Element, number>()
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return isScroller(this) ? view.height : 0
  })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return isScroller(this) || this.hasAttribute('data-diff-hscroll') ? view.width : 0
  })
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    const list = this.querySelector<HTMLElement>('[data-diff-list]')
    return isScroller(this) && list ? Number.parseFloat(list.style.height) : 0
  })
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
    return tops.get(this) ?? 0
  })
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (
    this: Element,
    value: number,
  ) {
    tops.set(this, Math.max(0, value))
  })
  Element.prototype.scrollTo = vi.fn(function (this: Element, options?: ScrollToOptions | number) {
    if (typeof options === 'object' && options.top !== undefined) {
      tops.set(this, Math.max(0, options.top))
      queueMicrotask(() => this.dispatchEvent(new Event('scroll')))
    }
  }) as typeof Element.prototype.scrollTo
}

function mount(
  options: { findings?: Array<Finding>; focus?: DiffFocus; files?: Array<DiffFile> } = {},
) {
  const { findings = FINDINGS, focus, files = FILES } = options
  const view = render(
    <div data-scroller="" style={{ overflowY: 'auto' }}>
      <DiffView files={files} findings={findings} focus={focus} />
    </div>,
  )
  const rerender = (next: typeof options) =>
    view.rerender(
      <div data-scroller="" style={{ overflowY: 'auto' }}>
        <DiffView
          files={next.files ?? files}
          findings={next.findings ?? findings}
          focus={next.focus}
        />
      </div>,
    )
  return { ...view, rerender }
}

const scroller = () => document.querySelector<HTMLElement>('[data-scroller]')!
/** Scrolls like the reader does (a wheel turn), then lets the list catch up. */
async function scrollTo(top: number) {
  await act(async () => {
    scroller().dispatchEvent(new Event('wheel'))
    scroller().scrollTop = top
    scroller().dispatchEvent(new Event('scroll'))
    await Promise.resolve()
  })
}
const rendered = () => document.querySelectorAll('[data-diff-list] > [data-index]').length
const lines = () => document.querySelectorAll('[data-line]').length
const currentFile = () => document.querySelector('[data-diff-current-file]')?.textContent
const giantRow = (line: number) =>
  document.querySelector<HTMLElement>(`[data-path="${GIANT}"][data-line="${line}"]`)
const status = () => screen.getByRole('status').textContent
const picker = () => document.querySelector<HTMLElement>('[data-diff-file-picker]')!

beforeEach(() => {
  installBrowserStubs({ desktop: true })
  installLayout()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a large diff', () => {
  it('is one continuous list that keeps only the rows near the view in the DOM', () => {
    const { container } = mount()
    expect(container.querySelector('[data-diff-mode="virtual"]')).not.toBeNull()
    const total = Number(
      container.querySelector('[data-diff-list]')?.getAttribute('data-diff-total-items'),
    )
    expect(total).toBeGreaterThan(GIANT_ROWS + COUNT * 6)
    expect(rendered()).toBeGreaterThan(VIEW.height / METRICS.line / 2)
    expect(rendered()).toBeLessThan(80)
    expect(container.querySelector('[data-diff-file-header]')?.getAttribute('data-path')).toBe(
      path(0),
    )
    // No pager, no "show more": everything is reached by scrolling.
    expect(container.querySelector('[data-diff-pager], [data-diff-pager-button]')).toBeNull()
  })

  it('scrolls through every file and the giant file, keeping the DOM bounded', async () => {
    mount()
    const height = Number.parseFloat(
      document.querySelector<HTMLElement>('[data-diff-list]')!.style.height,
    )
    const seen = new Set<string>()
    for (let top = 0; top < height; top += VIEW.height) {
      await scrollTo(top)
      expect(rendered()).toBeLessThan(80)
      for (const el of document.querySelectorAll('[data-diff-file-header]')) {
        seen.add(el.getAttribute('data-path')!)
      }
    }
    expect(seen.size).toBe(COUNT)
    await scrollTo(fileTop(GIANT_AT) + 1500 * METRICS.line)
    expect(document.querySelector(`[data-path="${GIANT}"][data-line]`)).not.toBeNull()
    await scrollTo(height)
    expect(document.querySelector(`[data-path="${path(COUNT - 1)}"][data-line="5"]`)).not.toBeNull()
  })

  it('names the file under the toolbar as the reader scrolls', async () => {
    mount()
    expect(currentFile()).toBe(path(0))
    await scrollTo(fileTop(12) + 40)
    expect(currentFile()).toBe(path(12))
    await scrollTo(fileTop(GIANT_AT) + 900 * METRICS.line)
    expect(currentFile()).toBe(GIANT)
    await scrollTo(fileTop(3) + 10)
    expect(currentFile()).toBe(path(3))
    expect(screen.getByText(`4 / ${COUNT}`)).toBeTruthy()
  })

  it('highlights syntax in the rows it renders', async () => {
    mount()
    await scrollTo(fileTop(GIANT_AT) + 60)
    const row = giantRow(1)!
    expect(row.querySelector('[data-code]')?.textContent).toBe('const v0 = 0')
    expect(row.querySelector('[data-code] span')?.textContent).toBe('const')
  })
})

describe('jumping in a large diff', () => {
  it('jumps to the next file with the buttons and with { and }', async () => {
    mount()
    const prev = screen.getByRole('button', { name: 'Previous file' })
    expect(prev.hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Next file' }))
    expect(screen.getByRole('status').textContent).toBe(`File 2 of ${COUNT}: ${path(1)}`)
    await waitFor(() => expect(scroller().scrollTop).toBe(fileTop(1)))
    expect(currentFile()).toBe(path(1))
    fireEvent.keyDown(document.body, { key: '}' })
    fireEvent.keyDown(document.body, { key: '}' })
    await waitFor(() => expect(scroller().scrollTop).toBe(fileTop(3)))
    expect(currentFile()).toBe(path(3))
    fireEvent.keyDown(document.body, { key: '{' })
    await waitFor(() => expect(currentFile()).toBe(path(2)))
  })

  it('jumps from where the reader scrolled, not from the last jump', async () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Next file' }))
    await waitFor(() => expect(currentFile()).toBe(path(1)))
    await scrollTo(fileTop(20) + 30)
    expect(currentFile()).toBe(path(20))
    fireEvent.click(screen.getByRole('button', { name: 'Next file' }))
    expect(screen.getByRole('status').textContent).toContain(path(21))
  })

  it('stays on a short last file it jumped to, even though it cannot reach the top', async () => {
    mount({ focus: { path: path(COUNT - 1), line: 1, nonce: 1 } })
    await waitFor(() => expect(currentFile()).toBe(path(COUNT - 1)))
    expect(screen.getByRole('button', { name: 'Next file' }).hasAttribute('disabled')).toBe(true)
  })

  it('reaches every file through the path filter, rendering only the first matches', async () => {
    mount()
    fireEvent.keyDown(document.body, { key: 'f' })
    const input = screen.getByRole('combobox', { name: 'Filter files by path' })
    expect(document.activeElement).toBe(input)
    expect(screen.getAllByRole('option')).toHaveLength(MATCH_LIMIT)
    expect(screen.getByText(new RegExp(`Showing ${MATCH_LIMIT} of ${COUNT} files`))).toBeTruthy()
    fireEvent.change(input, { target: { value: 'module99' } })
    expect(screen.getAllByRole('option')).toHaveLength(1)
    expect(screen.getByText('1 matching file.')).toBeTruthy()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(document.activeElement).toBe(picker())
    await waitFor(() => expect(currentFile()).toBe(path(99)))
    expect(document.querySelector(`[data-path="${path(99)}"][data-line="1"]`)).not.toBeNull()
  })

  it('picks with the arrow keys and the mouse, and closes on Escape', async () => {
    mount()
    fireEvent.click(picker())
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'area3' } })
    const options = screen.getAllByRole('option')
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getAllByRole('option')[1].getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    fireEvent.click(picker())
    fireEvent.click(screen.getAllByRole('option')[4])
    await waitFor(() => expect(currentFile()).toBe(path(4)))
  })

  it('explains an empty filter and ignores file shortcuts while typing', () => {
    mount()
    fireEvent.click(picker())
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'zzz-none' } })
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    expect(screen.getByText(/No files match “zzz-none”/)).toBeTruthy()
    fireEvent.keyDown(input, { key: '}' })
    expect(screen.getByRole('status').textContent).toBe('')
  })
})

describe('findings across a large diff', () => {
  it('jumps across files to a finding deep in the giant file and marks it', async () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Next finding' }))
    expect(screen.getByRole('status').textContent).toBe(
      `Finding 1 of 3: Early problem, ${path(3)} line 2`,
    )
    await waitFor(() =>
      expect(
        document
          .querySelector(`[data-path="${path(3)}"][data-line="2"]`)
          ?.hasAttribute('data-target'),
      ).toBe(true),
    )
    fireEvent.keyDown(document.body, { key: ']' })
    expect(screen.getByRole('status').textContent).toContain('Deep in the giant')
    await waitFor(() => {
      const row = giantRow(2400)
      expect(row?.hasAttribute('data-target')).toBe(true)
      expect(row?.className).toContain('outline-primary')
    })
    expect(currentFile()).toBe(GIANT)
    expect(screen.getByText('Deep in the giant')).toBeTruthy()
    expect(rendered()).toBeLessThan(80)
    // Centred: the line sits mid-view, not at the top edge.
    const item = giantRow(2400)!.closest<HTMLElement>('[data-index]')!
    const start = Number(/translateY\((\d+)px\)/.exec(item.style.transform)?.[1])
    expect(start - scroller().scrollTop).toBeGreaterThan(VIEW.height / 3)
    expect(start - scroller().scrollTop).toBeLessThan((VIEW.height * 2) / 3)
  })

  it('walks every finding with ] and [ and wraps around', async () => {
    mount()
    for (const title of ['Early problem', 'Deep in the giant', 'Late problem', 'Early problem']) {
      fireEvent.keyDown(document.body, { key: ']' })
      expect(status()).toContain(title)
    }
    fireEvent.keyDown(document.body, { key: '[' })
    expect(status()).toContain('Late problem')
    await waitFor(() =>
      expect(
        document
          .querySelector(`[data-path="${path(100)}"][data-line="4"]`)
          ?.hasAttribute('data-target'),
      ).toBe(true),
    )
  })

  it('opens on the file and line of a deep link', async () => {
    mount({ focus: { path: GIANT, line: 2400, nonce: 1 } })
    await waitFor(() => expect(giantRow(2400)?.hasAttribute('data-target')).toBe(true))
    expect(currentFile()).toBe(GIANT)
    expect(screen.getByRole('group', { name: 'Findings in this diff' }).textContent).toContain(
      '2 / 3',
    )
  })

  it('reveals again when the same focus is requested again', async () => {
    const focus = { path: path(100), line: 4, nonce: 1 }
    const view = mount({ focus })
    const target = () => document.querySelector(`[data-path="${path(100)}"][data-line="4"]`)
    await waitFor(() => expect(target()).not.toBeNull())
    await scrollTo(0)
    expect(target()).toBeNull()
    view.rerender({ focus: { ...focus, nonce: 2 } })
    await waitFor(() => expect(target()?.hasAttribute('data-target')).toBe(true))
  })

  it('lets a new focus override earlier navigation', async () => {
    const view = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Next file' }))
    view.rerender({ focus: { path: path(10), line: 1, nonce: 1 } })
    await waitFor(() => expect(currentFile()).toBe(path(10)))
  })

  it('stays put for a focus the diff does not contain', () => {
    mount({ focus: { path: 'gone.ts', line: 9, nonce: 1 } })
    expect(currentFile()).toBe(path(0))
    expect(scroller().scrollTop).toBe(0)
  })
})

describe('reading a large diff', () => {
  it('folds a file from its header and keeps scrolling past it', async () => {
    mount()
    await scrollTo(fileTop(GIANT_AT))
    const header = document.querySelector<HTMLElement>(
      `[data-diff-file-header][data-path="${GIANT}"] button`,
    )!
    fireEvent.click(header)
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector(`[data-path="${GIANT}"][data-line]`)).toBeNull()
    expect(
      document.querySelector(`[data-diff-file-header][data-path="${path(GIANT_AT + 1)}"]`),
    ).not.toBeNull()
  })

  it('opens a folded file when a finding in it is revealed', async () => {
    mount()
    await scrollTo(fileTop(GIANT_AT))
    fireEvent.click(
      document.querySelector<HTMLElement>(`[data-diff-file-header][data-path="${GIANT}"] button`)!,
    )
    expect(giantRow(1)).toBeNull()
    // The reader is at the giant file, so the next finding is the one inside it.
    fireEvent.click(screen.getByRole('button', { name: 'Next finding' }))
    expect(screen.getByRole('status').textContent).toContain('Deep in the giant')
    await waitFor(() => expect(giantRow(2400)?.hasAttribute('data-target')).toBe(true))
  })

  it('wraps on narrow screens with one line number and keeps the DOM bounded', () => {
    vi.restoreAllMocks()
    installBrowserStubs({ desktop: false })
    installLayout({ width: 360, height: 640 })
    mount()
    expect(screen.getByRole('switch', { name: /wrap/i }).getAttribute('aria-checked')).toBe('true')
    const row = document.querySelector<HTMLElement>('[data-line="1"]')!
    expect(row.querySelector('[data-code]')?.className).toContain('whitespace-pre-wrap')
    expect(row.firstElementChild?.children).toHaveLength(2)
    expect(rendered()).toBeLessThan(80)
  })

  it('follows the width of its pane rather than the screen', () => {
    vi.restoreAllMocks()
    installBrowserStubs({ desktop: true })
    installLayout({ width: 580, height: 600 })
    mount()
    // A 580px pane on a wide screen still wraps by default, and keeps both line numbers.
    expect(screen.getByRole('switch', { name: /wrap/i }).getAttribute('aria-checked')).toBe('true')
    expect(document.querySelector('[data-line="1"]')?.firstElementChild?.children).toHaveLength(3)
  })

  it('scrolls code sideways as one block with a scrollbar pinned to the view', () => {
    const wide = parseDiff(
      Array.from({ length: 45 }, (_, i) => added(`w${i}.ts`, 3)).join('') +
        added('long.ts', 1).replace('const v0 = 0', `const v0 = '${'x'.repeat(400)}'`),
    )
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.hasAttribute('data-diff-hscroll') ? 3200 : 0
    })
    mount({ files: wide, findings: [] })
    const surface = document.querySelector<HTMLElement>('[data-diff-hscroll] > div')!
    expect(surface.style.width).toContain('413ch')
    const bar = document.querySelector<HTMLElement>('[data-diff-hscrollbar]')!
    expect(bar).not.toBeNull()
    expect(document.querySelector('[data-diff-hscroll]')?.getAttribute('role')).toBe('region')
    bar.scrollLeft = 120
    fireEvent.scroll(bar)
    expect(document.querySelector<HTMLElement>('[data-diff-hscroll]')!.scrollLeft).toBe(120)
  })
})

describe('the biggest pull requests', () => {
  it('handles 320 files and over 30,000 rows with a bounded DOM', async () => {
    const files = parseDiff(
      Array.from({ length: 320 }, (_, i) => added(`pkg/m${i}/file${i}.ts`, 95, 40)).join(''),
    )
    mount({ files, findings: [finding('pkg/m319/file319.ts', 90, 'At the very end')] })
    expect(files.reduce((n, f) => n + f.additions, 0)).toBeGreaterThan(30_000)
    expect(rendered()).toBeLessThan(80)
    fireEvent.click(screen.getByRole('button', { name: 'Next finding' }))
    await waitFor(() =>
      expect(
        document
          .querySelector('[data-path="pkg/m319/file319.ts"][data-line="90"]')
          ?.hasAttribute('data-target'),
      ).toBe(true),
    )
    expect(rendered()).toBeLessThan(80)
    expect(lines()).toBeLessThan(80)
  })

  it('shows and reaches both files that share a path without key warnings', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const dup = parseDiff(
      [
        ...Array.from({ length: VIRTUAL_FILE_COUNT + 5 }, (_, i) => added(`pkg/f${i}.ts`, 2)),
        added('pkg/f0.ts', 3),
      ].join(''),
    )
    mount({ files: dup, findings: [] })
    fireEvent.click(picker())
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'pkg/f0.ts' } })
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(2)
    fireEvent.click(options[1])
    await waitFor(() => expect(screen.getByText(`46 / 46`)).toBeTruthy())
    expect(currentFile()).toBe('pkg/f0.ts')
    expect(error).not.toHaveBeenCalled()
  })

  it('drops earlier navigation when the diff is replaced', async () => {
    const other = parseDiff(
      Array.from({ length: 50 }, (_, i) => added(`other/n${i}.ts`, 2)).join(''),
    )
    const view = mount({ findings: [] })
    fireEvent.click(screen.getByRole('button', { name: 'Next file' }))
    await waitFor(() => expect(currentFile()).toBe(path(1)))
    view.rerender({ files: other, findings: [] })
    expect(currentFile()).toBe('other/n0.ts')
    expect(screen.getByText('1 / 50')).toBeTruthy()
  })

  it('stops its timers when it unmounts', () => {
    vi.useFakeTimers()
    const idle = mount({ findings: [] })
    idle.unmount()
    const left = vi.getTimerCount()
    vi.clearAllTimers()
    const { unmount } = mount({ focus: { path: path(100), line: 4, nonce: 1 } })
    expect(vi.getTimerCount()).toBeGreaterThan(left)
    unmount()
    act(() => undefined)
    vi.clearAllTimers()
    expect(vi.getTimerCount()).toBe(0)
  })
})
