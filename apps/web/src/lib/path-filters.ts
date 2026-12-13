/**
 * Path filters use CodeRabbit's `path_filters` syntax: a list of glob strings where a leading `!`
 * excludes. This is only the editor's view of that list. The server owns validation and decides
 * what is allowed; nothing here widens what Rook may read.
 */
export interface PathRule {
  /** The line exactly as it is saved. */
  raw: string
  kind: 'include' | 'exclude'
  pattern: string
}

export interface ParsedFilters {
  rules: Array<PathRule>
  /** A problem the editor can already see, so the user is not sent to the server to learn it. */
  error?: string
}

/** One pattern per line. Blank lines and repeats are dropped; order is kept. */
export function parsePathFilters(text: string): ParsedFilters {
  const rules: Array<PathRule> = []
  const seen = new Set<string>()
  let error: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const raw = line.trim()
    if (!raw || seen.has(raw)) {
      continue
    }
    seen.add(raw)
    const exclude = raw.startsWith('!')
    const pattern = exclude ? raw.slice(1).trim() : raw
    if (!pattern) {
      error ??= 'Add a pattern after “!”.'
      continue
    }
    rules.push({
      raw: exclude ? `!${pattern}` : pattern,
      kind: exclude ? 'exclude' : 'include',
      pattern,
    })
  }
  return { rules, error }
}

export const pathFilterList = (rules: ReadonlyArray<PathRule>): Array<string> =>
  rules.map((r) => r.raw)

export const pathFiltersToText = (filters: ReadonlyArray<string> | undefined): string =>
  (filters ?? []).join('\n')

export function sameFilters(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i])
}
