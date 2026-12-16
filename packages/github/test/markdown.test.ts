import { describe, expect, it } from 'vitest'
import { codeSpan, fenced, inlineText, summaryText } from '../src/markdown'

describe('untrusted markdown', () => {
  it('neutralizes mentions, issue references and team mentions', () => {
    const out = inlineText('ping @alice and @acme/team, see #123 and acme/repo#4', 500)
    expect(out).not.toMatch(/@alice/)
    expect(out).not.toMatch(/@acme/)
    expect(out).not.toMatch(/#123/)
    expect(out.replaceAll('\u200b', '')).toContain('@alice')
  })

  it('escapes raw HTML, including a forged Rook marker', () => {
    const out = inlineText(
      '<!-- rook:summary:v1 --><img src=x onerror=alert(1)><script>x</script>',
      500,
    )
    expect(out).not.toContain('<')
    expect(out).not.toMatch(/rook:summary:v1 -->/)
  })

  it('removes links, images and autolinks', () => {
    const out = inlineText(
      '![x](https://evil.example/p.png) [click](https://evil.example) https://evil.example www.evil.example a@b.example',
      500,
    )
    // every bracket is escaped, so no link or image can form
    expect(out).not.toMatch(/(?<!\\)[[\]]/)
    expect(out).not.toMatch(/https:\/\//)
    expect(out).not.toMatch(/www\./)
    expect(out).not.toMatch(/a@b/)
  })

  it('keeps inline code readable and safe', () => {
    expect(inlineText('call `foo_bar()` now', 100)).toBe('call `foo_bar()` now')
    expect(inlineText('x `` a ` b `` y', 100)).toContain('`` a ` b ``')
    // a stray backtick cannot open a span that swallows the rest of the comment
    expect(inlineText('a ` b <b>bold</b>', 100)).not.toContain('<b>')
  })

  it('strips bidi, zero-width and control characters', () => {
    const out = inlineText('a\u202eb\u200bc\u0000d\u2066e', 100)
    expect(out).toBe('abcde')
  })

  it('stops line-leading markdown from creating headings, lists, quotes or rules', () => {
    const out = inlineText('# Heading\n- item\n> quote\n---\n1. one\n    indented', 500)
    for (const line of out.split('\n')) {
      expect(
        line.startsWith('\\') ||
          line.startsWith('&gt;') ||
          line === '' ||
          line.startsWith('indented'),
      ).toBe(true)
    }
  })

  it('truncates by code point', () => {
    const out = inlineText('😀'.repeat(50), 10)
    expect(Array.from(out).length).toBeLessThanOrEqual(10)
  })

  it('builds fences that cannot be broken out of and are never suggestion blocks', () => {
    const out = fenced('x\n```\n<!-- rook:summary:v1 -->\n```suggestion\ny', 500)
    expect(out.startsWith('````text\n')).toBe(true)
    expect(out.endsWith('\n````')).toBe(true)
    expect(out.startsWith('```suggestion')).toBe(false)
  })

  it('renders paths as one safe code span', () => {
    expect(codeSpan('src/a`b.ts\nx', 100)).toBe('`` src/a`b.ts x ``')
    expect(codeSpan('   ', 100)).toBe('')
  })
})

describe('summary markdown', () => {
  it('keeps grouped release notes as a list and escapes every item', () => {
    const raw = [
      'Updated areas:',
      '',
      '* **Bug Fixes**',
      '  * Retries ping @alice <b>now</b>.',
      '',
      '* **Chores**',
      '  * Node base image is now pulled from the public ECR mirror.',
      '',
      'This review is incomplete. Some files were not reviewed because of size limits.',
    ].join('\n')
    const out = summaryText(raw, 1200)
    expect(out).toContain('* **Bug Fixes**\n  * Retries ping @​alice &lt;b&gt;now&lt;/b&gt;.')
    expect(out).toContain(
      '\n\n* **Chores**\n  * Node base image is now pulled from the public ECR mirror.\n\nThis review',
    )
    expect(out.startsWith('Updated areas:\n\n* **Bug Fixes**')).toBe(true)
  })

  it('escapes a prose summary and lists that Rook did not render', () => {
    expect(summaryText('A plain sentence.', 1200)).toBe('A plain sentence.')
    expect(summaryText('* **Anything**\n  * x', 1200)).toBe('\\* **Anything**\n\\* x')
  })
})
