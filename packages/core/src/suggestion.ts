/**
 * A committable suggestion: the exact current lines that end at a finding's line, and the lines
 * that replace them. Rook never applies it. The author decides on GitHub.
 */
export interface Replacement {
  before: Array<string>
  after: Array<string>
}

export const MAX_REPLACED_LINES = 10
export const MAX_REPLACEMENT_LINES = 20
export const MAX_REPLACEMENT_BYTES = 1500

const PATCH_HEADER = /^(?:@@ |\+\+\+ |--- |diff --git )/
const MARKUP = /```|<!--|-->/
const SECRET =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b/

/** Tabs are fine. Other controls, bidi overrides, invisible separators and lone surrogates are not. */
const UNSAFE = /[\p{Cc}\p{Cs}\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/u
const unsafeChar = (text: string) => UNSAFE.test(text.replaceAll('\t', ''))

function safeLines(value: unknown, max: number): value is Array<string> {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) {
    return false
  }
  let bytes = 0
  for (const line of value) {
    if (
      typeof line !== 'string' ||
      unsafeChar(line) ||
      MARKUP.test(line) ||
      PATCH_HEADER.test(line) ||
      SECRET.test(line)
    ) {
      return false
    }
    bytes += new TextEncoder().encode(line).length + 1
  }
  return bytes <= MAX_REPLACEMENT_BYTES
}

/**
 * The replacement when it is safe to show as one literal edit, otherwise undefined. This only
 * checks the text. Callers also check that `before` is exactly what the file has at that place.
 */
export function checkReplacement(value: unknown): Replacement | undefined {
  if (typeof value !== 'object' || value === null || !('before' in value) || !('after' in value)) {
    return undefined
  }
  const { before, after } = value
  if (
    !safeLines(before, MAX_REPLACED_LINES) ||
    !safeLines(after, MAX_REPLACEMENT_LINES) ||
    after.every((line) => line.trim() === '') ||
    before.join('\n') === after.join('\n')
  ) {
    return undefined
  }
  return { before: [...before], after: [...after] }
}
