// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { Markdown, parseBlocks } from './markdown'

afterEach(cleanup)

describe('Markdown', () => {
  it('never renders raw HTML from model output', () => {
    const { container } = render(
      <Markdown source={'Hello <script>alert(1)</script> <img src=x onerror=alert(1)>'} />,
    )
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toContain('<script>alert(1)</script>')
  })

  it('only links http(s) URLs and opens them safely', () => {
    const { container } = render(
      <Markdown source={'[ok](https://example.com) and [bad](javascript:alert(1))'} />,
    )
    const links = [...container.querySelectorAll('a')]
    expect(links).toHaveLength(1)
    expect(links[0]?.getAttribute('href')).toBe('https://example.com')
    expect(links[0]?.getAttribute('rel')).toContain('noopener')
    expect(container.textContent).toContain('bad')
  })

  it('does not load remote media', () => {
    const { container } = render(<Markdown source={'![tracking pixel](https://evil.test/p.png)'} />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toContain('tracking pixel')
  })

  it('neutralises @mentions instead of linking them', () => {
    const { container } = render(<Markdown source={'ping @octocat and @acme/team'} />)
    expect(container.querySelector('a')).toBeNull()
    expect(container.textContent).toContain('@octocat')
  })

  it('renders the grouped GitHub walkthrough and keeps escaped cell contents inert', () => {
    const src = [
      '<details open>',
      '<summary>Walkthrough (2 files)</summary>',
      '',
      '| Area | Changes |',
      '| --- | --- |',
      '| `apps/web/` · 2 files | Update a \\| b <img src=x> |',
      '',
      '</details>',
      '',
      '<sub>Reviewed commit `abc1234`</sub>',
    ].join('\n')
    const { container, getByRole } = render(<Markdown source={src} />)
    expect(getByRole('rowheader').textContent).toBe('apps/web/ · 2 files')
    expect(getByRole('cell').textContent).toBe('Update a | b <img src=x>')
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).not.toContain('<sub>')
  })

  it('renders code, lists and GitHub details blocks', () => {
    const src = [
      '<!-- rook:summary -->',
      'Use `x` here.',
      '',
      '- one',
      '- two',
      '',
      '<details>',
      '<summary>Walkthrough</summary>',
      '',
      '- `a.ts`: changed',
      '',
      '</details>',
      '',
      '```ts',
      'const a = 1',
      '```',
    ].join('\n')
    const { container, getByText } = render(<Markdown source={src} />)
    expect(container.textContent).not.toContain('rook:summary')
    // The details body stays collapsed (unmounted) until opened.
    expect(container.querySelectorAll('li').length).toBeGreaterThanOrEqual(2)
    expect(getByText('Walkthrough')).toBeTruthy()
    expect(container.querySelector('pre code')?.textContent).toBe('const a = 1')
  })
})

describe('parseBlocks', () => {
  it('keeps grouped release notes as one list with nested items', () => {
    const src = [
      '* **Bug Fixes**',
      '  * Browsers no longer download a GeoIP database on proxied launches.',
      '  * Retries stop after the third attempt.',
      '',
      '* **Chores**',
      '  * Node base image is now pulled from the public ECR mirror.',
      '',
      'This review is incomplete. 1 of 2 groups could not be reviewed.',
    ].join('\n')
    expect(parseBlocks(src)).toEqual([
      {
        type: 'ul',
        items: [
          {
            text: '**Bug Fixes**',
            children: [
              'Browsers no longer download a GeoIP database on proxied launches.',
              'Retries stop after the third attempt.',
            ],
          },
          {
            text: '**Chores**',
            children: ['Node base image is now pulled from the public ECR mirror.'],
          },
        ],
      },
      { type: 'p', text: 'This review is incomplete. 1 of 2 groups could not be reviewed.' },
    ])
    const { container } = render(<Markdown source={src} />)
    expect(container.querySelectorAll('ul ul li')).toHaveLength(3)
    expect(container.querySelector('li strong')?.textContent).toBe('Bug Fixes')
  })

  it('keeps separate lists apart when a paragraph comes between them', () => {
    const blocks = parseBlocks('- a\n\nText\n\n- b\n  continued')
    expect(blocks).toEqual([
      { type: 'ul', items: [{ text: 'a', children: [] }] },
      { type: 'p', text: 'Text' },
      { type: 'ul', items: [{ text: 'b continued', children: [] }] },
    ])
  })

  it('keeps nested details intact', () => {
    const blocks = parseBlocks('<details>\n<summary>A</summary>\n\ntext\n\n</details>')
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({ type: 'details', summary: 'A' })
  })
})
