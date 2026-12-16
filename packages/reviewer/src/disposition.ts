// Deterministic checks on the model's per-entry assessment. Plain TS, no I/O. Only `checked`
// earns coverage. Model-written needs and reasons are untrusted data: they are bounded here and
// never used as instructions or shown on GitHub.
import type { EntryNeed, PartAssessment } from './prompts'

export interface Dispositions {
  checked: Set<number>
  /** Open entries and the one thing each still needs, when it named one. */
  needs: Map<number, EntryNeed | undefined>
  /** Entries whose dependencies the model could not read. */
  blocked: Set<number>
}

/** Longest need target kept, in characters. */
export const MAX_NEED = 200

/**
 * The assessment as a complete, unique partition of entries 1..total, or undefined when it is
 * not one: an ID out of range, a duplicate, or a missing entry.
 */
export const dispositionsOf = (
  files: PartAssessment['files'],
  total: number,
): Dispositions | undefined => {
  const out: Dispositions = { checked: new Set(), needs: new Map(), blocked: new Set() }
  const seen = new Set<number>()
  for (const entry of files) {
    if (!Number.isInteger(entry.id) || entry.id < 1 || entry.id > total || seen.has(entry.id)) {
      return undefined
    }
    seen.add(entry.id)
    if (entry.status === 'checked') {
      out.checked.add(entry.id)
    } else if (entry.status === 'blocked') {
      out.blocked.add(entry.id)
    } else {
      const target = entry.need?.target.replaceAll(/\s+/g, ' ').trim().slice(0, MAX_NEED)
      out.needs.set(entry.id, entry.need && target ? { kind: entry.need.kind, target } : undefined)
    }
  }
  return seen.size === total ? out : undefined
}
