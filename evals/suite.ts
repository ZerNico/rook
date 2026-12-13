// Identity of the evaluation suite. Scores are only comparable within one suite version: a score
// from version 1 says nothing about version 2, even for a pair whose name is unchanged.
//
// Bump `version` and add a `history` entry whenever a pair's fixture, title, label or split
// changes, or a pair is added or removed. The digest then identifies the exact content.
import { createHash } from 'node:crypto'
import type { EvalCase } from './pair'

export const suiteVersion = 2

/** What each version changed. Version 1 is the suite behind the first live benchmark. */
export const history: ReadonlyArray<{ version: number; summary: string }> = [
  {
    version: 1,
    summary:
      'Twelve pairs. First live benchmark, scored under these original labels. Those scores are not results for a later version.',
  },
  {
    version: 2,
    summary:
      'order-sort: existing callers sort by real column names and a schema is present. workspace-provision: the clean half is inert when creation fails, and the pair moved from held-out to development because its transcript was inspected. locale-fallback: the note states which callers must not fail. receipt-retry: the note states the mail service idempotency contract. Added held-out pair cache-key. Other held-out pairs unchanged.',
  },
]

const canonical = (c: EvalCase) =>
  JSON.stringify({
    name: c.name,
    bugClass: c.bugClass,
    title: c.title,
    heldOut: c.heldOut === true,
    expected: c.expected,
    base: Object.entries(c.base).toSorted(([a], [b]) => a.localeCompare(b)),
    change: Object.entries(c.change).toSorted(([a], [b]) => a.localeCompare(b)),
  })

const digestOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16)

/** Digest of one case's fixture, title, anchors and split. */
export const caseDigest = (c: EvalCase) => digestOf(canonical(c))

/** Digest over the given cases, in a stable order. Changes when any fixture changes. */
export const suiteDigest = (cases: ReadonlyArray<EvalCase>) =>
  digestOf(
    cases
      .map(canonical)
      .toSorted((a, b) => a.localeCompare(b))
      .join('\n'),
  )
