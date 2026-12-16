// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { PathFiltersDialog } from './path-filters'
import { installBrowserStubs } from '../test/dom'
import { parsePathFilters, sameFilters } from '../lib/path-filters'

const save = vi.hoisted(() => ({
  mutate: vi.fn<(input: unknown, options?: { onSuccess?: () => void }) => void>(),
  isPending: false,
  isError: false,
  error: undefined as unknown,
}))
vi.mock('../lib/queries', () => ({ useSavePathFilters: () => save }))

const repo = { id: 'r1', fullName: 'acme/widgets' }

beforeEach(() => {
  installBrowserStubs({ desktop: true })
  save.mutate.mockReset()
  save.isPending = false
  save.isError = false
  save.error = undefined
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function open(pathFilters?: Array<string>, onOpenChange = vi.fn()) {
  render(<PathFiltersDialog repo={{ ...repo, pathFilters }} open onOpenChange={onOpenChange} />)
  return {
    onOpenChange,
    box: screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Patterns', hidden: true }),
  }
}

describe('parsePathFilters', () => {
  it('reads one rule per line, keeps order and drops blanks and repeats', () => {
    const { rules, error } = parsePathFilters('src/**\n\n  !**/*.snap  \nsrc/**\r\n!docs/**')
    expect(error).toBeUndefined()
    expect(rules.map((r) => [r.kind, r.raw])).toEqual([
      ['include', 'src/**'],
      ['exclude', '!**/*.snap'],
      ['exclude', '!docs/**'],
    ])
  })

  it('flags a bare exclusion mark without sending it anywhere', () => {
    const parsed = parsePathFilters('src/**\n!  ')
    expect(parsed.error).toMatch(/after/)
    expect(parsed.rules.map((r) => r.raw)).toEqual(['src/**'])
  })

  it('compares lists in order', () => {
    expect(sameFilters(['a', '!b'], ['a', '!b'])).toBe(true)
    expect(sameFilters(['a', '!b'], ['!b', 'a'])).toBe(false)
  })
})

describe('PathFiltersDialog', () => {
  it('explains the syntax and that built-ins and repository filters still apply', () => {
    open()
    const dialog = screen.getByRole('dialog', { hidden: true })
    expect(within(dialog).getByText(/path_filters/)).toBeTruthy()
    expect(within(dialog).getByText(/built-in exclusions/i)).toBeTruthy()
    expect(within(dialog).getByText(/the repository’s own filters still apply/)).toBeTruthy()
    expect(dialog.textContent).not.toContain('.coderabbit.yaml')
    expect(within(dialog).getByText(/only narrow what Rook reads/)).toBeTruthy()
  })

  it('shows the saved rules and labels includes and excludes', () => {
    const { box } = open(['src/**', '!**/*.snap'])
    expect(box.value).toBe('src/**\n!**/*.snap')
    const rules = screen.getByRole('list', { name: 'Parsed rules', hidden: true })
    const items = within(rules).getAllByRole('listitem', { hidden: true })
    expect(items[0].textContent).toContain('Only')
    expect(items[0].textContent).toContain('src/**')
    expect(items[1].textContent).toContain('Skip')
    expect(items[1].textContent).toContain('**/*.snap')
  })

  it('saves the cleaned list and closes when the save succeeds', () => {
    const { box, onOpenChange } = open()
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Save filters', hidden: true })
        .disabled,
    ).toBe(true)
    fireEvent.change(box, { target: { value: ' src/** \n\n!**/*.snap\nsrc/**' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save filters', hidden: true }))
    expect(save.mutate).toHaveBeenCalledTimes(1)
    expect(save.mutate.mock.calls[0]?.[0]).toEqual({
      id: 'r1',
      pathFilters: ['src/**', '!**/*.snap'],
    })
    // The route closes the dialog from the mutation's success callback, not before.
    expect(onOpenChange).not.toHaveBeenCalled()
    save.mutate.mock.calls[0]?.[1]?.onSuccess?.()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('clears overrides by saving an empty list', () => {
    const { box } = open(['src/**'])
    fireEvent.change(box, { target: { value: '\n  \n' } })
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters', hidden: true }))
    expect(save.mutate.mock.calls[0]?.[0]).toEqual({ id: 'r1', pathFilters: [] })
  })

  it('does not save an unchanged or malformed list', () => {
    const { box } = open(['src/**'])
    const submit = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Save filters',
      hidden: true,
    })
    expect(submit.disabled).toBe(true)
    fireEvent.change(box, { target: { value: 'src/**\n!' } })
    expect(screen.getByText('Add a pattern after “!”.')).toBeTruthy()
    expect(submit.disabled).toBe(true)
    fireEvent.submit(box.closest('form')!)
    expect(save.mutate).not.toHaveBeenCalled()
  })

  it('cancel closes without saving', () => {
    const { box, onOpenChange } = open(['src/**'])
    fireEvent.change(box, { target: { value: 'lib/**' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel', hidden: true }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(save.mutate).not.toHaveBeenCalled()
  })

  it('shows the server’s rejection and keeps the dialog open', () => {
    save.isError = true
    save.error = new Error('Pattern “[” is not a valid glob')
    open(['src/**'])
    expect(screen.getByRole('alert', { hidden: true }).textContent).toContain('not a valid glob')
    expect(screen.getByRole('dialog', { hidden: true })).toBeTruthy()
  })
})
