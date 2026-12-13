/**
 * A small, local, allocation-light syntax tokenizer. It returns plain data (kind + text) that
 * React renders as text nodes: no HTML strings, no remote grammars, no code execution. The input
 * is untrusted repository content, so every path here must be total, linear-ish and safe on
 * hostile or minified lines.
 */
export type TokenKind =
  | 'plain'
  | 'keyword'
  | 'string'
  | 'comment'
  | 'number'
  | 'literal'
  | 'type'
  | 'function'
  | 'property'
  | 'tag'

export interface Token {
  kind: TokenKind
  text: string
}

/** Carried between lines so block comments and multi-line strings keep their colour. */
export type LineState = { block: string | undefined }

export const INITIAL_STATE: LineState = { block: undefined }

/** Lines longer than this are shown plain; minified bundles must not stall the main thread. */
export const MAX_LINE_LENGTH = 1000
/** Beyond this many lines a file is shown plain rather than tokenized. */
export const MAX_HIGHLIGHT_LINES = 4000

interface Grammar {
  label: string
  keywords: ReadonlySet<string>
  literals: ReadonlySet<string>
  lineComments: ReadonlyArray<string>
  blockComment?: readonly [string, string]
  /** Quote characters that open a string ending on the same line unless the grammar says otherwise. */
  quotes: string
  /** Strings opened by these may continue onto the next line (template literals, triple quotes). */
  multilineQuotes?: ReadonlyArray<string>
  /** `Capitalised` identifiers are type names. */
  capsAreTypes?: boolean
  /** Identifiers followed by `(` are calls. */
  calls?: boolean
  /** `"key":` / `key:` property names. */
  keys?: 'json' | 'yaml' | 'toml'
  /** `$var` / `${var}` style words. */
  dollar?: boolean
  /** Markup tags. */
  tags?: boolean
  /** A quote that never closes on its line is text (an apostrophe), not a string. */
  strictQuotes?: boolean
  /** CSS-like at-rules and colours. */
  css?: boolean
}

const words = (s: string): ReadonlySet<string> => new Set(s.split(/\s+/).filter(Boolean))

const JS_KEYWORDS = words(`
  as async await break case catch class const continue debugger declare default delete do else
  enum export extends finally for from function get if implements import in instanceof interface
  keyof let namespace new of override private protected public readonly return satisfies set
  static super switch this throw try type typeof var void while with yield abstract
`)
const JS_LITERALS = words('true false null undefined NaN Infinity')

const PY_KEYWORDS = words(`
  and as assert async await break class continue def del elif else except finally for from global
  if import in is lambda nonlocal not or pass raise return try while with yield match case self
`)
const PY_LITERALS = words('True False None')

const GO_KEYWORDS = words(`
  break case chan const continue default defer else fallthrough for func go goto if import
  interface map package range return select struct switch type var
`)
const GO_LITERALS = words('true false nil iota')

const RUST_KEYWORDS = words(`
  as async await break const continue crate dyn else enum extern fn for if impl in let loop match
  mod move mut pub ref return self Self static struct super trait type unsafe use where while
`)
const RUST_LITERALS = words('true false None Some Ok Err')

const JAVA_KEYWORDS = words(`
  abstract as assert break case catch class const continue default do else enum extends final
  finally for fun fn foreach goto if implements import in instanceof interface internal is lateinit
  namespace native new object open override package private protected public return sealed static
  struct super switch synchronized this throw throws try typealias using val var virtual void
  volatile when while where yield
`)
const JAVA_LITERALS = words('true false null nil NULL nullptr None')

const SHELL_KEYWORDS = words(`
  if then else elif fi for while until do done case esac in function select return exit export
  local readonly set unset source alias cd echo eval exec trap shift
`)
const RUBY_KEYWORDS = words(`
  BEGIN END alias and begin break case class def defined do else elsif end ensure for if in
  module next not or redo rescue retry return self super then undef unless until when while yield
  require require_relative attr_reader attr_writer attr_accessor
`)
const SQL_KEYWORDS = words(`
  select from where and or not insert into values update set delete create alter drop table index
  view join left right inner outer full on group by order having limit offset as distinct union
  all primary key foreign references default constraint begin commit rollback returning with case
  when then else end is in like exists between unique cascade
  SELECT FROM WHERE AND OR NOT INSERT INTO VALUES UPDATE SET DELETE CREATE ALTER DROP TABLE INDEX
  VIEW JOIN LEFT RIGHT INNER OUTER FULL ON GROUP BY ORDER HAVING LIMIT OFFSET AS DISTINCT UNION
  ALL PRIMARY KEY FOREIGN REFERENCES DEFAULT CONSTRAINT BEGIN COMMIT ROLLBACK RETURNING WITH CASE
  WHEN THEN ELSE END IS IN LIKE EXISTS BETWEEN UNIQUE CASCADE
`)
const SQL_LITERALS = words('true false null TRUE FALSE NULL')
const NONE: ReadonlySet<string> = new Set()
const LITERALS_COMMON = words('true false null yes no on off True False None')

const GRAMMARS = {
  ts: {
    label: 'TypeScript',
    keywords: JS_KEYWORDS,
    literals: JS_LITERALS,
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: '"\'',
    multilineQuotes: ['`'],
    capsAreTypes: true,
    calls: true,
  },
  py: {
    label: 'Python',
    keywords: PY_KEYWORDS,
    literals: PY_LITERALS,
    lineComments: ['#'],
    quotes: '"\'',
    multilineQuotes: ['"""', "'''"],
    capsAreTypes: true,
    calls: true,
  },
  go: {
    label: 'Go',
    keywords: GO_KEYWORDS,
    literals: GO_LITERALS,
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: '"\'',
    multilineQuotes: ['`'],
    capsAreTypes: true,
    calls: true,
  },
  rust: {
    label: 'Rust',
    keywords: RUST_KEYWORDS,
    literals: RUST_LITERALS,
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: '"',
    capsAreTypes: true,
    calls: true,
  },
  clike: {
    label: 'C-family',
    keywords: JAVA_KEYWORDS,
    literals: JAVA_LITERALS,
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: '"\'',
    capsAreTypes: true,
    calls: true,
  },
  shell: {
    label: 'Shell',
    strictQuotes: true,
    keywords: SHELL_KEYWORDS,
    literals: NONE,
    lineComments: ['#'],
    quotes: '"\'',
    dollar: true,
  },
  ruby: {
    label: 'Ruby',
    keywords: RUBY_KEYWORDS,
    literals: words('true false nil'),
    lineComments: ['#'],
    quotes: '"\'',
    capsAreTypes: true,
    calls: true,
  },
  sql: {
    label: 'SQL',
    keywords: SQL_KEYWORDS,
    literals: SQL_LITERALS,
    lineComments: ['--'],
    blockComment: ['/*', '*/'],
    quotes: '"\'',
  },
  json: {
    label: 'JSON',
    keywords: NONE,
    literals: words('true false null'),
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: '"',
    keys: 'json',
  },
  yaml: {
    label: 'YAML',
    strictQuotes: true,
    keywords: NONE,
    literals: LITERALS_COMMON,
    lineComments: ['#'],
    quotes: '"\'',
    keys: 'yaml',
  },
  toml: {
    label: 'TOML',
    strictQuotes: true,
    keywords: NONE,
    literals: words('true false'),
    lineComments: ['#'],
    quotes: '"\'',
    keys: 'toml',
  },
  css: {
    label: 'CSS',
    keywords: NONE,
    literals: NONE,
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: '"\'',
    css: true,
  },
  markup: {
    label: 'Markup',
    strictQuotes: true,
    keywords: NONE,
    literals: NONE,
    lineComments: [],
    blockComment: ['<!--', '-->'],
    quotes: '"\'',
    tags: true,
  },
} satisfies Record<string, Grammar>

export type LanguageId = keyof typeof GRAMMARS

const BY_EXTENSION: Record<string, LanguageId> = {
  ts: 'ts',
  tsx: 'ts',
  mts: 'ts',
  cts: 'ts',
  js: 'ts',
  jsx: 'ts',
  mjs: 'ts',
  cjs: 'ts',
  py: 'py',
  pyi: 'py',
  go: 'go',
  rs: 'rust',
  java: 'clike',
  kt: 'clike',
  kts: 'clike',
  scala: 'clike',
  c: 'clike',
  h: 'clike',
  cc: 'clike',
  cpp: 'clike',
  cxx: 'clike',
  hpp: 'clike',
  cs: 'clike',
  swift: 'clike',
  php: 'clike',
  dart: 'clike',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  fish: 'shell',
  rb: 'ruby',
  sql: 'sql',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  css: 'css',
  scss: 'css',
  less: 'css',
  html: 'markup',
  htm: 'markup',
  xml: 'markup',
  svg: 'markup',
  vue: 'markup',
  svelte: 'markup',
}

const BY_FILENAME: Record<string, LanguageId> = {
  dockerfile: 'shell',
  makefile: 'shell',
  '.bashrc': 'shell',
  '.zshrc': 'shell',
  '.gitignore': 'shell',
  '.env': 'shell',
  gemfile: 'ruby',
  rakefile: 'ruby',
  'cargo.lock': 'toml',
}

/** Language for a repository path, or undefined when it should render as plain text. */
export function languageFor(path: string | undefined): LanguageId | undefined {
  if (!path) {
    return undefined
  }
  const name = (path.slice(path.lastIndexOf('/') + 1) || path).toLowerCase()
  const byName = BY_FILENAME[name]
  if (byName) {
    return byName
  }
  const dot = name.lastIndexOf('.')
  // A leading dot alone (".env") is a name, not an extension.
  return dot > 0 ? BY_EXTENSION[name.slice(dot + 1)] : undefined
}

export function languageLabel(path: string | undefined): string {
  const id = languageFor(path)
  return id ? GRAMMARS[id].label : 'Plain text'
}

const IDENT = /[A-Za-z_$][\w$]*/y
const NUMBER =
  /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)[A-Za-z%]*/y
const HEX_COLOR = /#[\da-fA-F]{3,8}\b/y
const CSS_AT = /@[\w-]+/y
const CSS_PROP = /[A-Za-z-][\w-]*(?=\s*:(?!:))/y
const SHELL_VAR = /\$(?:\{[^}\n]*\}|[A-Za-z_]\w*|[0-9@*#?!$-])/y
const TAG = /<\/?[A-Za-z][\w:.-]*|\/?>/y
const ATTR = /[A-Za-z_:@][\w:.-]*(?=\s*=)/y
const YAML_KEY = /^(\s*(?:-\s+)?)([^\s#:'"][^:#]*?|"[^"]*"|'[^']*')(\s*:)(?=\s|$)/
const TOML_KEY = /^(\s*)([A-Za-z0-9_.-]+|"[^"]*")(\s*=)/
const TOML_TABLE = /^\s*\[\[?[^\]\n]*\]\]?\s*$/

function push(out: Array<Token>, kind: TokenKind, text: string) {
  if (!text) {
    return
  }
  const last = out.at(-1)
  if (last && last.kind === kind) {
    last.text += text
  } else {
    out.push({ kind, text })
  }
}

/**
 * Scan from `from` to find the end of a quoted string. Returns the index after the closing quote,
 * or -1 when the string does not close on this line.
 */
function stringEnd(line: string, from: number, quote: string): number {
  let i = from
  while (i < line.length) {
    const c = line[i]
    if (c === '\\') {
      i += 2
      continue
    }
    if (line.startsWith(quote, i)) {
      return i + quote.length
    }
    i += 1
  }
  return -1
}

/**
 * Tokenize one line. `state` is the carry from the previous line (an open block comment or
 * multi-line string); the returned state is the carry to the next. Pass `INITIAL_STATE` for a
 * lone line. Concatenating the token texts always reproduces `line` exactly.
 */
export function tokenizeLine(
  line: string,
  language: LanguageId | undefined,
  state: LineState = INITIAL_STATE,
): { tokens: Array<Token>; state: LineState } {
  const out: Array<Token> = []
  if (!language || line.length > MAX_LINE_LENGTH) {
    push(out, 'plain', line)
    return { tokens: out, state }
  }
  const g: Grammar = GRAMMARS[language]
  let i = 0
  let carry: string | undefined = state.block

  // Resume a block comment / multi-line string opened on an earlier line.
  if (carry !== undefined) {
    const isComment = g.blockComment !== undefined && carry === g.blockComment[1]
    const end = isComment ? line.indexOf(carry) : stringEnd(line, 0, carry)
    if (end === -1) {
      push(out, isComment ? 'comment' : 'string', line)
      return { tokens: out, state }
    }
    const stop = isComment ? end + carry.length : end
    push(out, isComment ? 'comment' : 'string', line.slice(0, stop))
    i = stop
    carry = undefined
  }

  if (g.keys === 'yaml' || g.keys === 'toml') {
    const m = (g.keys === 'yaml' ? YAML_KEY : TOML_KEY).exec(line.slice(i))
    if (m) {
      push(out, 'plain', m[1])
      push(out, 'property', m[2])
      push(out, 'plain', m[3])
      i += m[0].length
    } else if (g.keys === 'toml' && TOML_TABLE.test(line)) {
      push(out, 'type', line)
      return { tokens: out, state: { block: undefined } }
    }
  }

  while (i < line.length) {
    const c = line[i]

    // Comments.
    if (g.blockComment && line.startsWith(g.blockComment[0], i)) {
      const close = g.blockComment[1]
      const end = line.indexOf(close, i + g.blockComment[0].length)
      if (end === -1) {
        push(out, 'comment', line.slice(i))
        return { tokens: out, state: { block: close } }
      }
      push(out, 'comment', line.slice(i, end + close.length))
      i = end + close.length
      continue
    }
    const lc = g.lineComments.find((p) => line.startsWith(p, i))
    if (
      lc !== undefined &&
      // `#` inside a shell word (`$#`, `a#b`) or `//` inside a URL-looking scheme is not a comment.
      (lc !== '#' || i === 0 || /\s/.test(line[i - 1])) &&
      !(lc === '//' && i > 0 && line[i - 1] === ':')
    ) {
      push(out, 'comment', line.slice(i))
      break
    }

    // Strings.
    const multi = g.multilineQuotes?.find((q) => line.startsWith(q, i))
    if (multi !== undefined) {
      const end = stringEnd(line, i + multi.length, multi)
      if (end === -1) {
        push(out, 'string', line.slice(i))
        return { tokens: out, state: { block: multi } }
      }
      push(out, 'string', line.slice(i, end))
      i = end
      continue
    }
    if (g.quotes.includes(c)) {
      const end = stringEnd(line, i + 1, c)
      if (end === -1 && g.strictQuotes) {
        push(out, 'plain', c)
        i += 1
        continue
      }
      const stop = end === -1 ? line.length : end
      const text = line.slice(i, stop)
      if (g.keys === 'json' && /^\s*:/.test(line.slice(stop))) {
        push(out, 'property', text)
      } else {
        push(out, 'string', text)
      }
      i = stop
      continue
    }

    // Markup.
    if (g.tags) {
      TAG.lastIndex = i
      const t = TAG.exec(line)
      if (t) {
        push(out, 'tag', t[0])
        i += t[0].length
        continue
      }
      ATTR.lastIndex = i
      const a = ATTR.exec(line)
      if (a) {
        push(out, 'property', a[0])
        i += a[0].length
        continue
      }
    }

    // CSS.
    if (g.css) {
      CSS_AT.lastIndex = i
      const at = CSS_AT.exec(line)
      if (at) {
        push(out, 'keyword', at[0])
        i += at[0].length
        continue
      }
      HEX_COLOR.lastIndex = i
      const hex = HEX_COLOR.exec(line)
      if (hex) {
        push(out, 'number', hex[0])
        i += hex[0].length
        continue
      }
      CSS_PROP.lastIndex = i
      const prop = CSS_PROP.exec(line)
      const brace = line.indexOf('{')
      // `a:hover {` is a selector; only names after the brace (or on brace-less lines) are properties.
      if (prop && (brace === -1 || brace < i)) {
        push(out, 'property', prop[0])
        i += prop[0].length
        continue
      }
    }

    // Shell variables.
    if (g.dollar && c === '$') {
      SHELL_VAR.lastIndex = i
      const v = SHELL_VAR.exec(line)
      if (v) {
        push(out, 'type', v[0])
        i += v[0].length
        continue
      }
    }

    // Numbers (not the tail of an identifier).
    if (/\d/.test(c) && !/[\w$]/.test(line[i - 1] ?? '')) {
      NUMBER.lastIndex = i
      const n = NUMBER.exec(line)
      if (n) {
        push(out, 'number', n[0])
        i += n[0].length
        continue
      }
    }

    // Identifiers.
    IDENT.lastIndex = i
    const id = IDENT.exec(line)
    if (id && !(g.label === 'Markup')) {
      const w = id[0]
      const after = line[i + w.length]
      let kind: TokenKind = 'plain'
      if (g.keywords.has(w)) {
        kind = 'keyword'
      } else if (g.literals.has(w)) {
        kind = 'literal'
      } else if (g.capsAreTypes && /^[A-Z][a-z0-9]/.test(w)) {
        kind = 'type' // `new Account(...)` and `Account.create()` read as the type either way
      } else if (g.calls && after === '(') {
        kind = 'function'
      }
      push(out, kind, w)
      i += w.length
      continue
    }

    // Anything else (punctuation, whitespace, non-ASCII): adjacent plain runs merge in push().
    push(out, 'plain', c)
    i += 1
  }
  return { tokens: out, state: carry === undefined ? INITIAL_STATE : { block: carry } }
}

/** Tokenize many lines, carrying block state. Oversized inputs come back plain. */
export function tokenizeLines(
  lines: ReadonlyArray<string>,
  language: LanguageId | undefined,
): Array<Array<Token>> {
  if (!language || lines.length > MAX_HIGHLIGHT_LINES) {
    return lines.map((l) => [{ kind: 'plain', text: l }])
  }
  let state = INITIAL_STATE
  return lines.map((l) => {
    const r = tokenizeLine(l, language, state)
    state = r.state
    return r.tokens
  })
}

/** Tailwind classes per token kind, built only from existing theme tokens and legible on diff tints. */
export const TOKEN_CLASS: Record<TokenKind, string | undefined> = {
  plain: undefined,
  keyword: 'text-[color-mix(in_oklch,var(--primary),var(--foreground)_22%)]',
  string: 'text-[color-mix(in_oklch,var(--success),var(--foreground)_38%)]',
  comment: 'text-muted-foreground italic',
  number: 'text-[color-mix(in_oklch,var(--warning),var(--foreground)_40%)]',
  literal: 'text-[color-mix(in_oklch,var(--warning),var(--foreground)_40%)]',
  type: 'text-[color-mix(in_oklch,var(--primary),var(--foreground)_45%)]',
  function: 'text-[color-mix(in_oklch,var(--primary),var(--foreground)_45%)] font-medium',
  property: 'text-[color-mix(in_oklch,var(--primary),var(--foreground)_30%)]',
  tag: 'text-[color-mix(in_oklch,var(--destructive),var(--foreground)_40%)]',
}
