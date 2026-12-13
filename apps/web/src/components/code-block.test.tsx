// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { CodeBlock } from './code-block'

afterEach(cleanup)

describe('CodeBlock', () => {
  it('highlights a known language and keeps the text byte-for-byte', () => {
    const code = "const a = 'x'\n\n  return null // done"
    const { container } = render(<CodeBlock code={code} path="src/a.ts" />)
    const el = container.querySelector('code')!
    expect(el.textContent).toBe(code)
    expect(el.querySelectorAll('span span').length).toBeGreaterThan(0)
    expect(screen.getByText('const').tagName).toBe('SPAN')
    expect(container.querySelector('pre')?.getAttribute('data-language')).toBe('ts')
  })

  it('renders an unknown language as plain text without highlighting', () => {
    const code = 'const a = 1'
    const { container } = render(<CodeBlock code={code} path="notes.weird" />)
    expect(container.querySelector('code')?.textContent).toBe(code)
    expect(container.querySelectorAll('code span span')).toHaveLength(0)
    expect(container.querySelector('pre')?.getAttribute('data-language')).toBe('text')
  })

  it('handles empty code and extensionless paths', () => {
    const { container } = render(<CodeBlock code="" path="" />)
    expect(container.querySelector('code')?.textContent).toBe('')
  })

  it('never turns repository text into markup', () => {
    const code = '<img src=x onerror="alert(1)"><script>alert(2)</script>'
    const { container } = render(<CodeBlock code={code} path="page.html" />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('code')?.textContent).toBe(code)
  })

  it('wraps by default and is not a tab stop', () => {
    const { container } = render(<CodeBlock code="a" path="a.ts" />)
    const pre = container.querySelector('pre')!
    expect(pre.className).toContain('whitespace-pre-wrap')
    expect(pre.hasAttribute('tabindex')).toBe(false)
  })

  it('becomes a labelled, focusable region when it scrolls instead of wrapping', () => {
    render(<CodeBlock code="a" path="a.py" wrap={false} />)
    const region = screen.getByRole('region', { name: 'Code, Python' })
    expect(region.getAttribute('tabindex')).toBe('0')
  })
})
