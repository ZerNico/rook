// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { Finding } from '@rook/core'
import { DiffView } from './diff-view'
import type { DiffFocus } from './diff-view'
import { parseDiff } from '../lib/diff'
import { installBrowserStubs } from '../test/dom'

const DIFF = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,4 @@
 const keep = 1
-const gone = 2
+const fresh = 'two'
+return null
 tail
diff --git a/lib/index.ts b/lib/index.ts
--- a/lib/index.ts
+++ b/lib/index.ts
@@ -1 +1,2 @@
 start
+export const z = 3
diff --git a/ui/index.ts b/ui/index.ts
--- a/ui/index.ts
+++ b/ui/index.ts
@@ -1 +1,2 @@
 begin
+export const q = 4
`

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

const FILES = parseDiff(DIFF)
const FINDINGS = [
  finding('src/a.ts', 3, 'Null leaks'),
  finding('lib/index.ts', 2, 'Export is wrong'),
  finding('ui/index.ts', 2, 'Q is stale'),
]

function mount(
  options: { findings?: Array<Finding>; focus?: DiffFocus; files?: typeof FILES } = {},
) {
  const { findings = FINDINGS, focus, files = FILES } = options
  return render(<DiffView files={files} findings={findings} focus={focus} />)
}

const scrollIntoView = () => vi.mocked(Element.prototype.scrollIntoView)
const findingPosition = () =>
  within(screen.getByRole('group', { name: 'Findings in this diff' })).getByText(/\d|finding/)
    .textContent
const row = (container: HTMLElement, path: string, line: number) =>
  container.querySelector<HTMLElement>(`[data-path="${path}"][data-line="${line}"]`)
const code = (container: HTMLElement, path: string, line: number) =>
  row(container, path, line)?.querySelector<HTMLElement>('[data-code]')
/** The line-number cells of a row: both sides, or only the new side. */
const numbers = (el: HTMLElement | null) => (el?.firstElementChild?.children.length ?? 0) - 1

beforeEach(() => installBrowserStubs({ desktop: true }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the continuous diff', () => {
  it('renders every file in one flow, each under its own header', () => {
    const { container } = mount()
    expect(container.querySelector('[data-diff-mode="plain"]')).not.toBeNull()
    const headers = [...container.querySelectorAll('[data-diff-file-header]')]
    expect(headers.map((h) => h.getAttribute('data-path'))).toEqual([
      'src/a.ts',
      'lib/index.ts',
      'ui/index.ts',
    ])
    expect(screen.getByRole('heading', { name: /lib\/index\.ts/ })).toBeTruthy()
    expect(row(container, 'ui/index.ts', 2)).not.toBeNull()
  })

  it('shows removed lines by their old number and added lines by their new one', () => {
    const { container } = mount()
    const removed = container.querySelector('[data-path="src/a.ts"][data-old-line="2"]')
    expect(removed?.getAttribute('data-kind')).toBe('del')
    expect(removed?.textContent).toContain('const gone = 2')
    expect(row(container, 'src/a.ts', 2)?.getAttribute('data-kind')).toBe('add')
  })

  it('folds and unfolds a file from its header', () => {
    const { container } = mount()
    const header = within(screen.getByRole('heading', { name: /src\/a\.ts/ })).getByRole('button')
    expect(header.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(header)
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(row(container, 'src/a.ts', 2)).toBeNull()
    expect(row(container, 'lib/index.ts', 2)).not.toBeNull()
    fireEvent.click(header)
    expect(row(container, 'src/a.ts', 2)).not.toBeNull()
  })

  it('shows anchored findings under their line', () => {
    const { container } = mount()
    const finding = container.querySelector('[data-diff-finding]')
    expect(finding?.textContent).toContain('Null leaks')
    expect(finding?.textContent).toContain('Because Null leaks')
    // Right after the line it is anchored on.
    const line = row(container, 'src/a.ts', 3)!.closest('[data-index]')!
    expect(line.nextElementSibling?.querySelector('[data-diff-finding]')).toBe(finding)
  })

  it('notes binary files and files without textual changes', () => {
    const files = parseDiff(
      'diff --git a/img.png b/img.png\nBinary files a/img.png and b/img.png differ\ndiff --git a/mode.sh b/mode.sh\nold mode 100644\nnew mode 100755\n',
    )
    mount({ files, findings: [] })
    expect(screen.getByText('Binary file not shown.')).toBeTruthy()
    expect(screen.getByText('No textual changes.')).toBeTruthy()
  })
})

describe('syntax highlighting in the diff', () => {
  it('colours tokens but keeps each line’s text intact', () => {
    const { container } = mount()
    const cell = code(container, 'src/a.ts', 2)!
    expect(cell.textContent).toBe("const fresh = 'two'")
    expect(within(cell).getByText('const').tagName).toBe('SPAN')
    expect(within(cell).getByText("'two'").tagName).toBe('SPAN')
  })

  it('shows unknown languages and markup-like text as inert plain text', () => {
    const files = parseDiff(
      'diff --git a/x.weird b/x.weird\n--- a/x.weird\n+++ b/x.weird\n@@ -1 +1 @@\n-a\n+const b <img onerror=x>\n',
    )
    const { container } = mount({ files, findings: [] })
    expect(container.querySelector('img')).toBeNull()
    expect(code(container, 'x.weird', 1)?.textContent).toBe('const b <img onerror=x>')
    expect(code(container, 'x.weird', 1)?.querySelectorAll('span')).toHaveLength(0)
  })
})

describe('wrapping', () => {
  it('wraps by default on narrow screens and hides the old-side line number', () => {
    installBrowserStubs({ desktop: false })
    const { container } = mount()
    expect(screen.getByRole('switch', { name: /wrap/i }).getAttribute('aria-checked')).toBe('true')
    expect(code(container, 'src/a.ts', 2)?.className).toContain('whitespace-pre-wrap')
    expect(numbers(row(container, 'src/a.ts', 2))).toBe(1)
  })

  it('scrolls sideways by default on wide screens and shows both line numbers', () => {
    const { container } = mount()
    expect(screen.getByRole('switch', { name: /wrap/i }).getAttribute('aria-checked')).toBe('false')
    expect(code(container, 'src/a.ts', 2)?.className).not.toContain('whitespace-pre-wrap')
    expect(numbers(row(container, 'src/a.ts', 2))).toBe(2)
  })

  it('sizes the code to its widest line so every row scrolls together', () => {
    const { container } = mount()
    const surface = container.querySelector<HTMLElement>('[data-diff-hscroll] > div')!
    expect(surface.style.width).toContain('19ch')
    fireEvent.click(screen.getByRole('switch', { name: /wrap/i }))
    expect(surface.style.width).toBe('100%')
  })

  it('lets the reader override the default either way', () => {
    const { container } = mount()
    const toggle = screen.getByRole('switch', { name: /wrap/i })
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(code(container, 'src/a.ts', 2)?.className).toContain('whitespace-pre-wrap')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-checked')).toBe('false')
  })
})

describe('finding navigation', () => {
  it('steps through findings in reading order and announces each', () => {
    mount()
    const next = screen.getByRole('button', { name: 'Next finding' })
    const status = screen.getByRole('status')
    expect(findingPosition()).toBe('3 findings')
    fireEvent.click(next)
    expect(status.textContent).toBe('Finding 1 of 3: Null leaks, src/a.ts line 3')
    expect(findingPosition()).toBe('1 / 3')
    fireEvent.click(next)
    expect(status.textContent).toContain('Finding 2 of 3: Export is wrong')
    fireEvent.click(next)
    fireEvent.click(next)
    expect(status.textContent).toContain('Finding 1 of 3')
  })

  it('goes backwards, starting from the last finding', () => {
    mount()
    const prev = screen.getByRole('button', { name: 'Previous finding' })
    fireEvent.click(prev)
    expect(screen.getByRole('status').textContent).toContain('Finding 3 of 3: Q is stale')
    fireEvent.click(prev)
    expect(screen.getByRole('status').textContent).toContain('Finding 2 of 3')
  })

  it('works from the keyboard with ] and [', () => {
    mount()
    fireEvent.keyDown(document.body, { key: ']' })
    expect(screen.getByRole('status').textContent).toContain('Finding 1 of 3')
    fireEvent.keyDown(document.body, { key: ']' })
    fireEvent.keyDown(document.body, { key: '[' })
    expect(screen.getByRole('status').textContent).toContain('Finding 1 of 3')
  })

  it('ignores the shortcuts while typing', () => {
    mount()
    const input = document.createElement('input')
    document.body.append(input)
    fireEvent.keyDown(input, { key: ']' })
    input.remove()
    expect(screen.getByRole('status').textContent).toBe('')
  })

  it('scrolls the targeted line into view and marks it', async () => {
    const { container } = mount()
    scrollIntoView().mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Next finding' }))
    await waitFor(() => {
      const el = row(container, 'src/a.ts', 3)!
      expect(scrollIntoView().mock.contexts).toContain(el.closest('[data-index]'))
      expect(scrollIntoView().mock.calls.at(-1)?.[0]).toMatchObject({ block: 'center' })
      expect(el.hasAttribute('data-target')).toBe(true)
      expect(el.className).toContain('outline-primary')
    })
  })

  it('continues from an incoming focus', () => {
    mount({ focus: { path: 'lib/index.ts', line: 2, nonce: 1 } })
    expect(findingPosition()).toBe('2 / 3')
    fireEvent.click(screen.getByRole('button', { name: 'Next finding' }))
    expect(screen.getByRole('status').textContent).toContain('Finding 3 of 3')
  })

  it('continues from the file the reader moved to', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Next file' }))
    fireEvent.click(screen.getByRole('button', { name: 'Next finding' }))
    expect(screen.getByRole('status').textContent).toContain('Finding 2 of 3: Export is wrong')
  })

  it('hides the controls when no finding is anchored in the diff', () => {
    mount({
      findings: [finding('src/a.ts', 1, 'On a context line'), finding('gone.ts', 1, 'Gone')],
    })
    expect(screen.queryByRole('button', { name: 'Next finding' })).toBeNull()
    fireEvent.keyDown(document.body, { key: ']' })
    expect(screen.getByRole('status').textContent).toBe('')
  })

  it('removes the shortcuts when the view unmounts', () => {
    const { unmount } = mount()
    unmount()
    fireEvent.keyDown(document.body, { key: ']' })
    expect(screen.queryByRole('status')).toBeNull()
  })
})

describe('file navigation', () => {
  it('names the file in view with previous and next jumps', () => {
    const { container } = mount()
    const nav = screen.getByRole('navigation', { name: 'Files in this diff' })
    expect(container.querySelector('[data-diff-current-file]')?.textContent).toBe('src/a.ts')
    expect(
      within(nav).getByRole('button', { name: 'Previous file' }).hasAttribute('disabled'),
    ).toBe(true)
    fireEvent.click(within(nav).getByRole('button', { name: 'Next file' }))
    expect(container.querySelector('[data-diff-current-file]')?.textContent).toBe('lib/index.ts')
    expect(screen.getByRole('status').textContent).toBe('File 2 of 3: lib/index.ts')
  })

  it('reports how many findings each file holds to assistive tech', () => {
    mount()
    fireEvent.keyDown(document.body, { key: 'f' })
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'a.ts' } })
    expect(screen.getByRole('option').textContent).toContain('1 finding')
  })

  it('keeps the toolbar to controls, without the totals the review header already shows', () => {
    const { container } = mount()
    const bar = container.querySelector<HTMLElement>('[data-diff-toolbar]')!
    expect(bar.textContent).not.toMatch(/[+−]\d/)
    expect(bar.textContent).not.toMatch(/\d+ files?\b/)
    expect(bar.querySelectorAll('[data-diff-nav]')).toHaveLength(1)
    expect(within(bar).getByRole('switch', { name: /wrap/i })).toBeTruthy()
    expect(within(bar).getByRole('group', { name: 'Findings in this diff' })).toBeTruthy()
  })

  it('gives every toolbar button a touch-sized target', () => {
    mount()
    for (const name of ['Previous file', 'Next file', 'Previous finding', 'Next finding']) {
      expect(screen.getByRole('button', { name }).className).toContain('size-10')
    }
    expect(document.querySelector('[data-diff-file-picker]')?.className).toContain('h-10')
  })

  it('opens the file list inside the toolbar and closes it on Escape', () => {
    const { container } = mount()
    fireEvent.keyDown(document.body, { key: 'f' })
    const bar = container.querySelector('[data-diff-toolbar]')!
    expect(bar.querySelector('[data-diff-file-list]')).not.toBeNull()
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
    expect(bar.querySelector('[data-diff-file-list]')).toBeNull()
  })

  it('is absent for a single-file diff', () => {
    mount({ files: FILES.slice(0, 1) })
    expect(screen.queryByRole('navigation', { name: 'Files in this diff' })).toBeNull()
  })

  it('scrolls to a file and opens it when it was collapsed', async () => {
    const big = `diff --git a/big.ts b/big.ts\n--- a/big.ts\n+++ b/big.ts\n@@ -1,500 +1,500 @@\n${Array.from(
      { length: 500 },
      (_, i) => `+const v${i} = ${i}`,
    ).join('\n')}\n`
    const files = [...FILES, ...parseDiff(big)]
    const { container } = mount({ files })
    expect(row(container, 'big.ts', 1)).toBeNull()
    scrollIntoView().mockClear()
    fireEvent.keyDown(document.body, { key: 'f' })
    const input = screen.getByRole('combobox', { name: 'Filter files by path' })
    fireEvent.change(input, { target: { value: 'big' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(row(container, 'big.ts', 1)).not.toBeNull()
      const header = container.querySelector('[data-diff-file-header][data-path="big.ts"]')
      expect(scrollIntoView().mock.contexts).toContain(header?.closest('[data-index]'))
      expect(scrollIntoView().mock.calls.at(-1)?.[0]).toMatchObject({ block: 'start' })
    })
  })
})

describe('empty states', () => {
  it('explains an empty or loading diff', () => {
    const { rerender } = render(<DiffView files={[]} findings={[]} />)
    expect(screen.getByText(/no diff is available/i)).toBeTruthy()
    rerender(<DiffView files={[]} findings={[]} loading />)
    expect(screen.getByText(/loading diff/i)).toBeTruthy()
  })
})
