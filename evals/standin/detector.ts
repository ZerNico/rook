// A detector is one narrow bug-class rule for the stand-in model. `find` looks only at the diff.
// `check` then has to earn the verdict with tool results (callers, definitions, surrounding code).
// Detectors never see case names, expected anchors or fixture identifiers.
import type { DiffFile } from './diff-view'
import type { Probe } from './probe'

export interface Claim {
  title: string
  severity: 'critical' | 'major' | 'minor'
  trigger: string
  consequence: string
  explanation: string
  /** Each entry starts with a `path:line` location, as Rook requires. */
  evidence: Array<string>
  suggestion: string
}

/** A place in the diff that matches a rule's shape. */
export interface Target {
  path: string
  /** Added line the finding would be anchored at. */
  line: number
}

export type Outcome = Claim | 'clear' | 'pending'

export interface Detector<T extends Target> {
  /** Bug class handled by this rule; used in internal labels only. */
  id: string
  find: (files: Array<DiffFile>) => Array<T>
  /** Decide from tool results. Return 'pending' while a lookup is outstanding. */
  check: (target: T, probe: Probe) => Outcome
  /** What a reviewer that never opens a tool would claim for this target. */
  naive: (target: T) => Claim
}

export interface Judged {
  path: string
  line: number
  outcome: Outcome
  naive: Claim
}

/** Detector with its target type erased, so rules of different shapes can share one registry. */
export interface Rule {
  id: string
  judge: (
    files: Array<DiffFile>,
    probe: Probe,
    only?: { path: string; line: number },
  ) => Array<Judged>
}

export const rule = <T extends Target>(d: Detector<T>): Rule => ({
  id: d.id,
  judge: (files, probe, only) =>
    d
      .find(files)
      .filter((t) => !only || (t.path === only.path && t.line === only.line))
      .map((t) => ({
        path: t.path,
        line: t.line,
        outcome: d.check(t, probe),
        naive: d.naive(t),
      })),
})

/** Evidence entry for a location the stand-in actually saw. */
export const at = (path: string, line: number, note: string) => `${path}:${line}: ${note}`

/** First result that is a claim; otherwise pending if any lookup is outstanding, else clear. */
export const firstClaim = (outcomes: Array<Outcome>): Outcome =>
  outcomes.find((o): o is Claim => typeof o === 'object') ??
  (outcomes.includes('pending') ? 'pending' : 'clear')
