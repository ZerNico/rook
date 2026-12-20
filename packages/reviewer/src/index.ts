export { adaptiveKeys, type AdaptiveKey } from './schedule'
export type { ReviewMemory } from './memory'
export type { AddressedProof, AddressedProofs, Baseline } from './follow-up'
export type { ReviewCheckpoint } from './checkpoint'
import { Effect } from 'effect'
import { resolveCommit } from './git'
import { describeError } from './model'
import { explainPolicyLines } from './policy'
import { loadPolicy, prepare } from './snapshot'

export { review, reviewWith, type ReviewInput, type ReviewOptions } from './review'
export {
  verifyClaims,
  investigateSlice,
  SLICE_ALLOWANCE,
  type ClaimAllowance,
  type ClaimVerdict,
  type CodeSlice,
  type SliceAllowance,
  type SliceInvestigation,
} from './benchmark'
export {
  answerFinding,
  ANSWER_BUDGET,
  type AnswerInput,
  type AnswerResult,
  type AnswerUsage,
} from './answer'
export { testProvider } from './provider'
export { normalizeBaseUrl, type ModelConfig } from './model'
export {
  defaultBudget,
  exclusionReason,
  pathFiltersError,
  branchMatcher,
  skippedBy,
  skipRulesError,
  type SkipRules,
  automaticRules,
  chatAutoReply,
  type Budget,
  type Policy,
  type ReviewLearning,
} from './policy'

/** Run a reviewer effect as a Promise; aborting the signal interrupts it (closing requests and git). */
export const runEffect = <A>(effect: Effect.Effect<A, Error>, signal?: AbortSignal): Promise<A> =>
  Effect.runPromise(effect, signal ? { signal } : undefined)

/** Effective policy from a trusted revision, with provenance; optionally for one path. */
export const explainPolicy = (
  cwd: string,
  revision: string,
  path?: string,
): Effect.Effect<Array<string>, Error> =>
  Effect.gen(function* () {
    const commit = yield* resolveCommit(cwd, revision)
    const policy = yield* loadPolicy(cwd, commit)
    return [`Revision: ${revision} (${commit})`, ...explainPolicyLines(policy, path)]
  }).pipe(Effect.mapError((e) => new Error(describeError(e))))

/** What a review would send to the model (numbered diff and policy), without any inference. */
export const inspectChange = (cwd: string, base: string, head: string) =>
  prepare({ cwd, base, head }).pipe(
    Effect.map((s) => ({
      baseTip: s.baseTip,
      mergeBase: s.mergeBase,
      head: s.head,
      diff: s.inventory,
      policy: s.policyLines,
      files: s.files.map((f) => ({ path: f.path, status: f.status, added: f.added.size })),
      skipped: s.skipped,
      blocked: s.policy.errors,
    })),
    Effect.mapError((e) => new Error(describeError(e))),
  )
