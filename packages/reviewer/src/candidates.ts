// What Rook keeps of a candidate list, whatever the model sent. A reply that ran into the length
// limit still holds every candidate it finished, and one candidate can never grow without bound.
// Plain TS: nothing here talks to a model.
import { Option, Schema } from 'effect'
import { Candidate } from './prompts'
import type { PlainVerdict } from './prompts'

const decodeCandidate = Schema.decodeUnknownOption(Candidate)

/** Index just past the object that starts at `from`, or -1 when the text ends inside it. */
const objectEnd = (text: string, from: number) => {
  let depth = 0
  let quoted = false
  for (let i = from; i < text.length; i++) {
    const ch = text[i]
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
      if (depth === 0) {
        return i + 1
      }
    }
  }
  return -1
}

/**
 * The complete candidates at the start of a review answer that was cut off or is not valid JSON.
 * Candidates come first in the answer, so a reply that hit the length limit ends inside a later
 * candidate or after the list. Reading stops at the first entry that is unfinished or not a valid
 * candidate. Anything else in the text is ignored. Every finished candidate is kept: the reply
 * limit already bounds how many one answer can hold.
 */
export const salvageCandidates = (text: string): Array<Candidate> => {
  const match = /"candidates"\s*:\s*\[/.exec(text)
  if (!match) {
    return []
  }
  const out: Array<Candidate> = []
  let i = match.index + match[0].length
  for (;;) {
    while (i < text.length && /[\s,]/.test(text[i] ?? '')) {
      i++
    }
    if (text[i] !== '{') {
      break
    }
    const end = objectEnd(text, i)
    if (end < 0) {
      break
    }
    let value: unknown
    try {
      value = JSON.parse(text.slice(i, end))
    } catch {
      break
    }
    const candidate = decodeCandidate(value)
    if (Option.isNone(candidate)) {
      break
    }
    out.push(candidate.value)
    i = end
  }
  return out
}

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
  const explanation = clip(given.explanation ?? '', CANDIDATE_LIMITS.explanation)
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
  explanation: clip(c.explanation, CANDIDATE_LIMITS.explanation),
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
