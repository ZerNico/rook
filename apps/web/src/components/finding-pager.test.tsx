// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { Finding } from '@rook/core'
import {
  FindingPager,
  findingContext,
  findingDomId,
  findingText,
  suggestionCode,
} from './finding-pager'
import { SCENARIOS } from '../test/reviews'
import { parseDiff } from '../lib/diff'
import { findingKey } from '../lib/review'
import { installBrowserStubs } from '../test/dom'

const files = parseDiff(SCENARIOS.regression.diff)
const base = SCENARIOS.regression.outcome.result!.findings[0]

const make = (over: Partial<Finding>): Finding => ({ ...base, ...over })
const first = make({ severity: 'critical', title: 'Null reaches the caller' })
const second = make({
  line: 21,
  severity: 'major',
  title: 'The signature change breaks callers',
  suggestion: '```ts\nexport function findAccount(id: string): Account\n```',
  evidence: [],
})
const third = make({ path: 'src/elsewhere.ts', line: 3, severity: 'minor', title: 'Outside diff' })

function mount(findings: Array<Finding>, extra: { focusKey?: string; keyboard?: boolean } = {}) {
  const onViewInDiff = vi.fn()
  const utils = render(
    <FindingPager findings={findings} files={files} onViewInDiff={onViewInDiff} {...extra} />,
  )
  return { ...utils, onViewInDiff }
}

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true })
}

const title = () => screen.getByRole('heading', { level: 3 }).textContent

beforeEach(() => installBrowserStubs({ desktop: true }))
afterEach(() => {
  cleanup()
  setClipboard(undefined)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('findingContext', () => {
  it('returns the surrounding hunk lines with the finding line marked, deletions kept', () => {
    const ctx = findingContext(files, 'src/accounts/store.ts', 24)!
    expect(ctx.from).toBe(21)
    expect(ctx.to).toBe(27)
    const text = ctx.rows.map((r) => `${r.kind}:${r.tokens.map((t) => t.text).join('')}`)
    expect(text).toContain("del:    throw new NotFoundError('account ' + id)")
    const marked = ctx.rows.filter((r) => r.mark)
    expect(marked).toHaveLength(1)
    expect(marked[0]).toMatchObject({ kind: 'add', newNo: 24 })
  })

  it('returns nothing for a path or line outside the diff', () => {
    expect(findingContext(files, 'src/missing.ts', 1)).toBeUndefined()
    expect(findingContext(files, 'src/accounts/store.ts', 400)).toBeUndefined()
  })
})

describe('finding text helpers', () => {
  it('copies title, severity, location, explanation, scenario, fix and evidence', () => {
    const text = findingText(base)
    expect(text.startsWith(`${base.title} (Major)\nsrc/accounts/store.ts:24`)).toBe(true)
    expect(text).toContain(`How it fails: ${base.failureScenario}`)
    expect(text).toContain(`Suggested fix:\n${base.suggestion}`)
    expect(text).toContain(`- ${base.evidence[0]}`)
  })

  it('does not repeat the same explanation when copying or displaying the scenario', () => {
    const explanation = 'The lookup fails on a miss.'
    const f = make({ explanation, failureScenario: ` ${explanation} ` })
    expect(findingText(f).split(explanation)).toHaveLength(2)
    mount([f])
    expect(screen.getAllByText(explanation)).toHaveLength(1)
    expect(screen.queryByText('How it fails.')).toBeNull()
  })

  it('unwraps fenced suggestions and leaves prose alone', () => {
    expect(suggestionCode('```ts\nconst a = 1\n```')).toBe('const a = 1')
    expect(suggestionCode('Handle the null.')).toBeUndefined()
  })
})

describe('FindingPager', () => {
  it('shows one verified finding with severity, location, code context and highlighted line', () => {
    const { container } = mount([first])
    expect(title()).toBe('Null reaches the caller')
    expect(screen.getByText('Critical')).toBeTruthy()
    expect(screen.getByText('Verified')).toBeTruthy()
    // A single finding needs no pager.
    expect(screen.queryByRole('button', { name: 'Next finding' })).toBeNull()
    const code = screen.getByRole('region', {
      name: /code around src\/accounts\/store\.ts line 24/i,
    })
    const marked = code.querySelectorAll('[data-mark]')
    expect(marked).toHaveLength(1)
    expect(marked[0].textContent).toContain('return null')
    expect(marked[0].getAttribute('aria-current')).toBe('true')
    expect(container.querySelector(`#${CSS.escape(findingDomId(first))}`)).toBeTruthy()
  })

  it('pages through findings with buttons and [ ] shortcuts, bounded at both ends', () => {
    mount([first, second, third])
    const prev = screen.getByRole('button', { name: 'Previous finding' })
    const next = screen.getByRole('button', { name: 'Next finding' })
    expect(screen.getByText('1 of 3')).toBeTruthy()
    expect(prev.hasAttribute('disabled')).toBe(true)
    fireEvent.click(next)
    expect(title()).toBe('The signature change breaks callers')
    expect(screen.getByText('2 of 3')).toBeTruthy()
    fireEvent.keyDown(window, { key: ']' })
    expect(title()).toBe('Outside diff')
    expect(screen.getByRole('button', { name: 'Next finding' }).hasAttribute('disabled')).toBe(true)
    fireEvent.keyDown(window, { key: ']' })
    expect(title()).toBe('Outside diff')
    fireEvent.keyDown(window, { key: '[' })
    expect(title()).toBe('The signature change breaks callers')
  })

  it('ignores [ ] while disabled or while typing', () => {
    const { unmount } = mount([first, second], { keyboard: false })
    fireEvent.keyDown(window, { key: ']' })
    expect(title()).toBe('Null reaches the caller')
    unmount()
    mount([first, second])
    const input = document.createElement('input')
    document.body.append(input)
    fireEvent.keyDown(input, { key: ']' })
    expect(title()).toBe('Null reaches the caller')
    input.remove()
  })

  it('opens the deep-linked finding and follows later deep links', () => {
    const { rerender } = mount([first, second, third], { focusKey: findingKey(third) })
    expect(title()).toBe('Outside diff')
    rerender(
      <FindingPager
        findings={[first, second, third]}
        files={files}
        onViewInDiff={() => undefined}
        focusKey={findingKey(second)}
      />,
    )
    expect(title()).toBe('The signature change breaks callers')
  })

  it('falls back to the first finding for an unknown deep link', () => {
    mount([first, second], { focusKey: 'nope:1:missing' })
    expect(title()).toBe('Null reaches the caller')
  })

  it('keeps the selected finding when a live update inserts one before it', () => {
    const { rerender } = mount([first, second])
    fireEvent.click(screen.getByRole('button', { name: 'Next finding' }))
    rerender(
      <FindingPager
        findings={[third, first, second]}
        files={files}
        onViewInDiff={() => undefined}
      />,
    )
    expect(title()).toBe('The signature change breaks callers')
    expect(screen.getByText('3 of 3')).toBeTruthy()
  })

  it('reveals the suggested fix on demand and resets it per finding', () => {
    mount([first, second])
    const toggle = screen.getByRole('button', { name: /suggested fix/i })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(screen.getByRole('button', { name: /hide suggested fix/i })).toBeTruthy()
    expect(screen.getByText(/maybeFindAccount/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Next finding' }))
    expect(
      screen.getByRole('button', { name: /suggested fix/i }).getAttribute('aria-expanded'),
    ).toBe('false')
  })

  it('opens the finding in the diff and flags anchors outside it', () => {
    const { onViewInDiff } = mount([third])
    expect(screen.getByText(/isn’t in the diff, so it can’t get an inline comment/)).toBeTruthy()
    expect(screen.queryByRole('region', { name: /code around/i })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /view in diff/i }))
    expect(onViewInDiff).toHaveBeenCalledWith('src/elsewhere.ts', 3)
  })

  it('omits view-in-diff when no diff was captured', () => {
    render(<FindingPager findings={[first]} files={[]} onViewInDiff={() => undefined} />)
    expect(screen.queryByRole('button', { name: /view in diff/i })).toBeNull()
  })

  it('copies the finding and confirms it, then says when the clipboard is unavailable', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn(() => Promise.resolve())
    setClipboard({ writeText })
    const { unmount } = mount([first])
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy finding' }))
    })
    expect(writeText).toHaveBeenCalledWith(findingText(first))
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy()
    expect(screen.getByText('Copy finding: copied')).toBeTruthy()
    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(screen.getByRole('button', { name: 'Copy finding' })).toBeTruthy()
    unmount()

    setClipboard(undefined)
    mount([first])
    fireEvent.click(screen.getByRole('button', { name: 'Copy finding' }))
    expect(screen.getAllByText('Copy unavailable').length).toBeGreaterThan(0)
  })

  it('copies the suggested fix code without its fence', async () => {
    const writeText = vi.fn(() => Promise.resolve())
    setClipboard({ writeText })
    mount([second])
    fireEvent.click(screen.getByRole('button', { name: /suggested fix/i }))
    const fix = screen.getByText('Copy fix').closest('button')!
    await act(async () => {
      fireEvent.click(fix)
    })
    expect(writeText).toHaveBeenCalledWith('export function findAccount(id: string): Account')
    expect(within(fix.parentElement!).getByText('Copied')).toBeTruthy()
  })
})
