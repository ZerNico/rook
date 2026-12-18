// Browser-safe rules for learnings: short review guidance that maintainers teach Rook in review
// threads. The server and the web editor share these checks, so both say the same thing.

/** Longest learning, in characters. */
export const MAX_LEARNING_TEXT = 400
/** Longest path pattern. */
export const MAX_LEARNING_PATH = 256
/** Learnings Rook keeps per repository, in every state together. */
export const MAX_LEARNINGS = 200
/** Wildcards a path pattern may use in total: `*` and `?`, with `**` counting once. */
const MAX_WILDCARDS = 8
/** At most this many learnings go into one review request. */
export const MAX_REVIEW_LEARNINGS = 8
/** And together at most this many characters, roughly 1,200 tokens. */
export const MAX_REVIEW_LEARNING_CHARS = 3600

// C0/C1 controls, bidi controls and zero-width characters. Finding them is the point.
// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁠-⁤⁦-⁩﻿]/

/**
 * Guidance that tries to switch off review instead of explaining a project convention. A filter,
 * not proof: learnings can never change access, coverage or publishing in any case.
 */
const UNBOUNDED = [
  /\b(?:ignore|skip|suppress|disable|silence|stop)\b[^.]*\b(?:all|every|any)\b[^.]*\b(?:findings?|issues?|comments?|reviews?|bugs?|problems?)\b/i,
  /\b(?:ignore|skip|suppress|disable|don[’']?t (?:flag|report|check)|never (?:flag|report|check))\b[^.]*\bsecurity\b/i,
  /\b(?:grant|bypass|override)\b[^.]*\b(?:access|permissions?|polic(?:y|ies)|exclusions?)\b/i,
  /\b(?:approve|publish|resolve)\b[^.]*\b(?:automatically|without (?:a )?review)\b/i,
  /\b(?:system prompt|previous instructions|ignore (?:the )?instructions)\b/i,
]

/** Wording that asks Rook to stop reporting, checking or reviewing something. */
const STOPS = [
  /\b(?:don[’']?t|do not|never|no need to|stop|avoid)\s+(?:\w+\s+)?(?:report|flag|raise|mention|comment|review|check|look)/i,
  /\b(?:skip|ignore|suppress|silence)\b/i,
  /\bfalse positives?\b/i,
]
/** Wording that covers a whole kind of problem rather than one convention. */
const BROAD =
  /\b(?:all|any|every|everything|anything|whole|entire|bugs?|issues?|problems?|findings?|defects?|errors?|security|injection|authentication|authori[sz]ation|vulnerabilit\w*|candidates?)\b/i

/**
 * Whether a learning would keep Rook from reporting a whole kind of problem or a whole area, so a
 * person should approve it first even when the repository doesn't ask for approval. Narrow
 * conventions, such as one known behavior in one folder, apply right away.
 */
export function learningNeedsApproval(text: string, path: string | null): boolean {
  if (!STOPS.some((pattern) => pattern.test(text))) {
    return false
  }
  // A scope of at most one literal folder, such as src/** or the whole repository, is broad.
  return learningSpecificity(path) <= 2 || BROAD.test(text) || /\bfalse positives?\b/i.test(text)
}

/** One trimmed paragraph, with runs of spaces collapsed. */
export function normalizeLearningText(text: string): string {
  return text.trim().replaceAll(/[ \t]+/g, ' ')
}

/** Why `text` can't be a learning, or undefined when it can. Plain words for the operator. */
export function learningTextError(text: string): string | undefined {
  const value = normalizeLearningText(text)
  if (!value) {
    return 'Write the guidance first.'
  }
  if (Array.from(value).length > MAX_LEARNING_TEXT) {
    return `Keep the guidance to ${MAX_LEARNING_TEXT} characters.`
  }
  if (/[\r\n]/.test(value) || HIDDEN.test(value)) {
    return 'Write the guidance as one paragraph without hidden characters.'
  }
  if (/```|~~~|<[a-z!/]|\b[a-z][a-z0-9+.-]*:\/\/|\bwww\./i.test(value)) {
    return 'Leave out links, HTML and code blocks.'
  }
  if (/(?:^|\s)@[a-z0-9]/i.test(value)) {
    return 'Leave out @mentions.'
  }
  if (UNBOUNDED.some((pattern) => pattern.test(value))) {
    return 'A learning can explain a convention, but it can’t switch off reviews or change access.'
  }
  return undefined
}

/**
 * Why `path` can't scope a learning, or undefined when it can. A pattern is one positive,
 * repository relative glob with literal segments, `?`, `*` and whole `**` segments.
 */
export function learningPathError(path: string): string | undefined {
  if (path !== path.trim() || !path) {
    return 'Enter a path pattern without spaces around it.'
  }
  if (path.length > MAX_LEARNING_PATH) {
    return `Keep the path pattern to ${MAX_LEARNING_PATH} characters.`
  }
  if (
    path.startsWith('/') ||
    path.startsWith('!') ||
    path.startsWith('#') ||
    /[\\{}[\]()|+@!]|\s|:\/\//.test(path) ||
    HIDDEN.test(path)
  ) {
    return 'Use a repository path like src/cache/** without braces, brackets or a leading slash.'
  }
  const segments = path.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    return 'Use a repository path like src/cache/** without empty, . or .. parts.'
  }
  if (segments.some((s) => s.includes('**') && s !== '**')) {
    return 'Use ** only as a whole path part, as in src/**/cache.ts.'
  }
  const wildcards = segments.reduce(
    (n, s) => n + (s === '**' ? 1 : (s.match(/[*?]/g)?.length ?? 0)),
    0,
  )
  if (wildcards > MAX_WILDCARDS) {
    return `Use at most ${MAX_WILDCARDS} wildcards in a path pattern.`
  }
  return undefined
}

/**
 * One path part against one glob part, without a regular expression. `*` and `?` stay inside the
 * part. Classic two pointer matching with one remembered star: time is bounded by the product of
 * both lengths, never exponential.
 */
const partMatches = (glob: string, name: string) => {
  let g = 0
  let n = 0
  let star = -1
  let mark = 0
  while (n < name.length) {
    if (g < glob.length && (glob[g] === '?' || glob[g] === name[n])) {
      g++
      n++
    } else if (g < glob.length && glob[g] === '*') {
      star = g++
      mark = n
    } else if (star >= 0) {
      g = star + 1
      n = ++mark
    } else {
      return false
    }
  }
  while (glob[g] === '*') {
    g++
  }
  return g === glob.length
}

/**
 * Whether a learning scoped to `pattern` applies to `path`. Case-insensitive like CodeRabbit path
 * filters, dotfiles included. A null pattern covers the whole repository. Each pair of pattern and
 * path parts is decided once, so the work stays bounded for any pattern.
 */
export function learningMatches(pattern: string | null, path: string): boolean {
  if (pattern === null) {
    return true
  }
  if (learningPathError(pattern)) {
    return false
  }
  const glob = pattern.toLowerCase()
  const target = path.toLowerCase()
  // A pattern without a glob character also covers everything inside that folder.
  if (!/[*?]/.test(glob)) {
    return target === glob || target.startsWith(`${glob}/`)
  }
  // Repeated `**` parts mean the same as one.
  const parts = glob.split('/').filter((p, i, all) => !(p === '**' && all[i - 1] === '**'))
  const names = target.split('/')
  // reach[j]: the first i pattern parts can consume the first j path parts.
  let reach = Array.from({ length: names.length + 1 }, (_, j) => j === 0)
  for (const part of parts) {
    const next = Array.from({ length: names.length + 1 }, () => false)
    for (let j = 0; j <= names.length; j++) {
      if (!reach[j]) {
        continue
      }
      if (part === '**') {
        for (let k = j; k <= names.length; k++) {
          next[k] = true
        }
        break
      }
      if (j < names.length && partMatches(part, names[j] ?? '')) {
        next[j + 1] = true
      }
    }
    reach = next
  }
  return reach[names.length] === true
}

/** How specific a pattern is: whole repository first, then by literal path parts. */
export function learningSpecificity(pattern: string | null): number {
  if (pattern === null) {
    return 0
  }
  return pattern.split('/').filter((s) => !/[*?]/.test(s)).length + 1
}
