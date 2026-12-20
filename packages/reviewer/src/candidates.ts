// Bound investigator reports and validate independent verdicts.
import type { Candidate, PlainVerdict } from './prompts'
import type { FileDiff } from './diff'
import { isLocated } from './excerpts'

/**
 * Whether an answer ends before its JSON does: empty, inside a string, or with an object or array
 * still open. That is what a reply looks like when it ran into the length limit. An answer that
 * closes everything it opened and still does not parse, such as one with a trailing comma, has a
 * syntax error. It needs a format repair, not more room.
 */
export const looksCut = (text: string) => {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '')
  if (t === '') {
    return true
  }
  let depth = 0
  let quoted = false
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]
    if (quoted) {
      if (ch === '\\') {
        i++
      } else if (ch === '"') {
        quoted = false
      }
    } else if (ch === '"') {
      quoted = true
    } else if (ch === '{' || ch === '[') {
      depth++
    } else if (ch === '}' || ch === ']') {
      depth--
    }
  }
  return quoted || depth > 0
}

/** Longest text each field may carry on to verification and into a finding, in characters. */
export const CANDIDATE_LIMITS = {
  title: 200,
  trigger: 600,
  consequence: 600,
  explanation: 1200,
  evidence: 400,
  evidenceEntries: 5,
  suggestion: 1200,
} as const

/** At most `max` characters, ending at a sentence or a word when the text has to be cut. */
const clip = (text: string, max: number) => {
  const t = text.trim()
  if (t.length <= max) {
    return t
  }
  const head = t.slice(0, max)
  const sentence = Math.max(head.lastIndexOf('. '), head.lastIndexOf('.\n')) + 1
  if (sentence > max / 2) {
    return head.slice(0, sentence)
  }
  const word = head.lastIndexOf(' ')
  return `${head.slice(0, word > max / 2 ? word : max).trimEnd()} ...`
}

export const boundExplanation = (text: string) => clip(text, CANDIDATE_LIMITS.explanation)

/** A trigger or explanation shorter than this says nothing a reader could act on. */
const MIN_CORRECTED_CHARS = 12

/**
 * Which trigger a confirming verdict stands for. `stated`: the one in the claim, also for a
 * verdict without the field. An object: another trigger, with the text to publish in place of
 * the claim's, within the same bounds as a candidate. `unusable`: the verifier confirmed another
 * trigger and did not describe it, so neither trigger may be published.
 */
export const correctedOf = (verdict: Pick<typeof PlainVerdict.Type, 'corrected'>) => {
  const given = verdict.corrected
  if (given === undefined || given === null) {
    return 'stated' as const
  }
  const trigger = clip(given.trigger ?? '', CANDIDATE_LIMITS.trigger + CANDIDATE_LIMITS.consequence)
  const explanation = boundExplanation(given.explanation ?? '')
  if (trigger.length < MIN_CORRECTED_CHARS || explanation.length < MIN_CORRECTED_CHARS) {
    return 'unusable' as const
  }
  // The suggestion was written for the other trigger. It stays only on an explicit yes.
  return { trigger, explanation, suggestionFits: given.suggestionFits === true }
}

/** A candidate with every text field within `CANDIDATE_LIMITS`. Short candidates are unchanged. */
export const boundCandidate = (c: Candidate): Candidate => ({
  ...c,
  title: clip(c.title, CANDIDATE_LIMITS.title),
  trigger: clip(c.trigger, CANDIDATE_LIMITS.trigger),
  consequence: clip(c.consequence, CANDIDATE_LIMITS.consequence),
  explanation: boundExplanation(c.explanation),
  // The location comes first in an entry, so a cut keeps it.
  evidence: c.evidence
    .slice(0, CANDIDATE_LIMITS.evidenceEntries)
    .map((entry) => clip(entry, CANDIDATE_LIMITS.evidence)),
  // Half a fix is worse than none.
  suggestion:
    c.suggestion === null || c.suggestion.length > CANDIDATE_LIMITS.suggestion
      ? null
      : c.suggestion,
})

/** Cheap checks shared by reportFinding and the final screening pass. Only
 * the fixed hint goes back to the model. Never suggest an alternative line. */
export function reportProblem(files: ReadonlyArray<FileDiff>, path: string, c: Candidate) {
  const file = files.find((f) => f.path === path)
  if (!file) {
    return {
      reason: `it points at ${path}, which is not one of the reviewed changed files`,
      hint: 'a file in the supplied diff',
    }
  }
  if (!c.title.trim() || !c.trigger.trim() || !c.consequence.trim() || !c.explanation.trim()) {
    return {
      reason: 'it is missing a title, trigger, consequence or explanation',
      hint: 'a title, concrete trigger, consequence and explanation',
    }
  }
  if (!c.evidence.some(isLocated)) {
    return {
      reason: 'none of its evidence has a file location',
      hint: 'evidence starting with path:line',
    }
  }
  if (!Number.isInteger(c.line) || !file.added.has(c.line)) {
    // Only an otherwise usable report on visible context can be repaired.
    const context =
      file.added.size > 0 &&
      file.hunks.some((h) => h.lines.some((l) => l.kind === 'context' && l.newLine === c.line))
    return {
      reason: `it points at ${path}:${c.line}, which is not an added line in the diff`,
      hint: 'the head line number of a relevant + line',
      anchors: context ? file.added : undefined,
    }
  }
  return undefined
}
