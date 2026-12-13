// Shape of an eval case and the helper that builds a regression/clean pair from one definition.
// Both halves of a pair share the same change by construction; only unchanged code elsewhere differs.
import type { Files } from './repo'

export interface EvalCase {
  name: string
  pair: string
  kind: 'regression' | 'clean'
  /** Short label for the kind of defect the pair is about. Never sent to a model. */
  bugClass: string
  base: Files
  change: Files
  title: string
  /** Expected findings as path:line anchors. Empty for clean cases. */
  expected: Array<{ path: string; line: number }>
  /** Held out from prompt tuning; only scored. */
  heldOut?: boolean
}

export interface PairSpec {
  /** Stable identifier; becomes `<id>/regression` and `<id>/clean`. */
  id: string
  bugClass: string
  /** Pull request title. It reaches the model, so it describes the change and never the risk. */
  title: string
  heldOut?: boolean
  /** Files that exist before the change in both halves. */
  shared: Files
  /** The reviewed change. Identical in both halves. */
  change: Files
  /** Where the finding belongs: an added line in `change[path]` containing `includes` exactly once. */
  anchor: { path: string; includes: string }
  /** Unchanged surrounding code that makes the change harmful. */
  regression: Files
  /** Unchanged surrounding code that makes the same change safe. */
  clean: Files
}

/** 1-based line of the only line in `source` that contains `needle`. */
export const lineOf = (source: string, needle: string) => {
  const hits = source.split('\n').flatMap((text, i) => (text.includes(needle) ? [i + 1] : []))
  if (hits.length !== 1) {
    throw new Error(
      `Expected exactly one line containing ${JSON.stringify(needle)}, found ${hits.length}`,
    )
  }
  return hits[0] ?? 0
}

export const definePair = (spec: PairSpec): [EvalCase, EvalCase] => {
  const changed = spec.change[spec.anchor.path]
  if (typeof changed !== 'string') {
    throw new Error(`${spec.id}: anchor path ${spec.anchor.path} is not a changed text file`)
  }
  const line = lineOf(changed, spec.anchor.includes)
  const half = (kind: EvalCase['kind'], context: Files): EvalCase => ({
    name: `${spec.id}/${kind}`,
    pair: spec.id,
    kind,
    bugClass: spec.bugClass,
    title: spec.title,
    base: { ...spec.shared, ...context },
    change: spec.change,
    expected: kind === 'regression' ? [{ path: spec.anchor.path, line }] : [],
    ...(spec.heldOut ? { heldOut: true } : null),
  })
  return [half('regression', spec.regression), half('clean', spec.clean)]
}
