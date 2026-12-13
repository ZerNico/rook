import { describe, expect, it } from 'vitest'
import {
  INITIAL_STATE,
  languageFor,
  languageLabel,
  MAX_HIGHLIGHT_LINES,
  MAX_LINE_LENGTH,
  tokenizeLine,
  tokenizeLines,
} from './highlight'
import type { LanguageId, Token } from './highlight'

const joined = (tokens: Array<Token>) => tokens.map((t) => t.text).join('')
const kinds = (tokens: Array<Token>) => tokens.filter((t) => t.kind !== 'plain')
const ts = (line: string) => tokenizeLine(line, 'ts').tokens

describe('languageFor', () => {
  it('maps extensions and well-known file names', () => {
    expect(languageFor('src/a.tsx')).toBe('ts')
    expect(languageFor('lib/Thing.PY')).toBe('py')
    expect(languageFor('deploy/Dockerfile')).toBe('shell')
    expect(languageFor('config/app.yml')).toBe('yaml')
    expect(languageFor('x/y/.env')).toBe('shell')
  })
  it('returns undefined for unknown or odd paths', () => {
    expect(languageFor('README')).toBeUndefined()
    expect(languageFor('photo.png')).toBeUndefined()
    expect(languageFor('')).toBeUndefined()
    expect(languageFor(undefined)).toBeUndefined()
    expect(languageFor('dir/.hidden')).toBeUndefined()
    expect(languageFor('a/b/')).toBeUndefined()
  })
  it('labels unknown languages as plain text', () => {
    expect(languageLabel('a.rs')).toBe('Rust')
    expect(languageLabel('a.unknown')).toBe('Plain text')
  })
})

describe('tokenizeLine', () => {
  it('colours keywords, strings, numbers, literals, types and calls', () => {
    const t = ts("const n = 42; return new Account('x', null) // done")
    expect(kinds(t)).toEqual([
      { kind: 'keyword', text: 'const' },
      { kind: 'number', text: '42' },
      { kind: 'keyword', text: 'return' },
      { kind: 'keyword', text: 'new' },
      { kind: 'type', text: 'Account' },
      { kind: 'string', text: "'x'" },
      { kind: 'literal', text: 'null' },
      { kind: 'comment', text: '// done' },
    ])
  })

  it('marks function calls but not plain identifiers', () => {
    expect(kinds(ts('foo.bar(baz)'))).toEqual([{ kind: 'function', text: 'bar' }])
  })

  it('does not treat a URL scheme as a line comment', () => {
    const t = ts("fetch('https://example.com') // real")
    expect(t.filter((x) => x.kind === 'comment').map((x) => x.text)).toEqual(['// real'])
    expect(t.find((x) => x.kind === 'string')?.text).toBe("'https://example.com'")
  })

  it('does not colour digits that end an identifier', () => {
    expect(kinds(ts('const a1 = b2'))).toEqual([{ kind: 'keyword', text: 'const' }])
  })

  it('carries block comments and multi-line strings across lines', () => {
    const lines = ['/* open', 'still comment', 'end */ const x = `a', 'b${c}', 'd` + 1']
    const out = tokenizeLines(lines, 'ts')
    expect(out[0]).toEqual([{ kind: 'comment', text: '/* open' }])
    expect(out[1]).toEqual([{ kind: 'comment', text: 'still comment' }])
    expect(out[2]?.[0]).toEqual({ kind: 'comment', text: 'end */' })
    expect(out[2]?.at(-1)).toEqual({ kind: 'string', text: '`a' })
    expect(out[3]).toEqual([{ kind: 'string', text: 'b${c}' }])
    expect(out[4]?.[0]).toEqual({ kind: 'string', text: 'd`' })
    expect(out[4]?.find((x) => x.kind === 'number')?.text).toBe('1')
  })

  it('handles Python triple quotes and hash comments', () => {
    const out = tokenizeLines(['x = """a', 'b""" # c', 'def f(): pass'], 'py')
    expect(out[0]?.at(-1)).toEqual({ kind: 'string', text: '"""a' })
    expect(out[1]?.[0]).toEqual({ kind: 'string', text: 'b"""' })
    expect(out[1]?.at(-1)).toEqual({ kind: 'comment', text: '# c' })
    expect(out[2]?.[0]).toEqual({ kind: 'keyword', text: 'def' })
  })

  it('finds JSON keys, YAML keys and TOML tables', () => {
    expect(kinds(tokenizeLine('  "name": "rook", "ok": true', 'json').tokens)).toEqual([
      { kind: 'property', text: '"name"' },
      { kind: 'string', text: '"rook"' },
      { kind: 'property', text: '"ok"' },
      { kind: 'literal', text: 'true' },
    ])
    expect(kinds(tokenizeLine('  - name: web # c', 'yaml').tokens)).toEqual([
      { kind: 'property', text: 'name' },
      { kind: 'comment', text: '# c' },
    ])
    expect(kinds(tokenizeLine('[server.http]', 'toml').tokens)).toEqual([
      { kind: 'type', text: '[server.http]' },
    ])
    expect(kinds(tokenizeLine('port = 8080', 'toml').tokens)).toEqual([
      { kind: 'property', text: 'port' },
      { kind: 'number', text: '8080' },
    ])
  })

  it('keeps an apostrophe in prose or markup as text', () => {
    const t = tokenizeLine("<p>Don't panic</p>", 'markup').tokens
    expect(t.some((x) => x.kind === 'string')).toBe(false)
    expect(t.filter((x) => x.kind === 'tag').length).toBeGreaterThan(0)
  })

  it('treats CSS selectors and declarations differently', () => {
    expect(kinds(tokenizeLine('a:hover { color: #fff; margin: 0 }', 'css').tokens)).toEqual([
      { kind: 'property', text: 'color' },
      { kind: 'number', text: '#fff' },
      { kind: 'property', text: 'margin' },
      { kind: 'number', text: '0' },
    ])
  })

  it('renders unknown languages and oversized lines as one plain token', () => {
    expect(tokenizeLine('const x = 1', undefined).tokens).toEqual([
      { kind: 'plain', text: 'const x = 1' },
    ])
    const long = 'const a = 1;'.repeat(MAX_LINE_LENGTH)
    expect(tokenizeLine(long, 'ts').tokens).toEqual([{ kind: 'plain', text: long }])
  })

  it('shows huge inputs plain', () => {
    const lines = Array.from({ length: MAX_HIGHLIGHT_LINES + 1 }, () => 'const a = 1')
    expect(tokenizeLines(lines, 'ts').every((l) => l.length === 1 && l[0]?.kind === 'plain')).toBe(
      true,
    )
  })
})

describe('tokenizer safety', () => {
  const LANGS: Array<LanguageId> = [
    'ts',
    'py',
    'go',
    'rust',
    'clike',
    'shell',
    'ruby',
    'sql',
    'json',
    'yaml',
    'toml',
    'css',
    'markup',
  ]
  const HOSTILE = [
    '',
    '   ',
    '\t',
    '"unterminated',
    "'",
    '`',
    '\\',
    '\\\\\\',
    '/*',
    '*/',
    '"""',
    '<!--',
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '$' + '{'.repeat(50),
    '0x' + 'f'.repeat(300),
    '1e' + '9'.repeat(300),
    '😀 "ünïcode" ключ: значение',
    '\u0000\u0001 ',
    '('.repeat(500),
    '#'.repeat(500),
    '- - - - key: [',
    'a'.repeat(900),
  ]

  it('always reproduces the input exactly and never throws', () => {
    for (const lang of LANGS) {
      let state = INITIAL_STATE
      for (const line of HOSTILE) {
        const r = tokenizeLine(line, lang, state)
        expect(joined(r.tokens)).toBe(line)
        state = r.state
      }
    }
  })

  it('does not take long pathological lines quadratic time', () => {
    const line = 'a'.repeat(200) + '"'.repeat(400) + '\\'.repeat(300)
    const start = performance.now()
    for (const lang of LANGS) {
      tokenizeLine(line, lang)
    }
    expect(performance.now() - start).toBeLessThan(500)
  })
})
