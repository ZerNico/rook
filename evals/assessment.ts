// Per-entry assessments for scripted providers. Synthetic data only.
import type { Json } from './scripted-provider'

/** Whether a structured request asks for a disposition of every numbered file entry. */
export const isAssessment = (format: unknown) => JSON.stringify(format ?? {}).includes('"blocked"')

/**
 * Dispositions for entries 1..total. Entries in `checked` are done, every other entry stays open
 * with a generic question as its need.
 */
export const statuses = (
  total: number,
  checked: Iterable<number>,
  need = 'How do the callers use the changed code?',
): { files: Array<Json> } => {
  const done = new Set(checked)
  return {
    files: Array.from({ length: total }, (_, i) => i + 1).map((id) =>
      done.has(id)
        ? { id, status: 'checked', need: null, reason: null }
        : { id, status: 'open', need: { kind: 'question', target: need }, reason: null },
    ),
  }
}
