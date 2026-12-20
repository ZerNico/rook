// Manual benchmark adapters. Both use the same conversations and accounting as a review.
import type { ReviewResult, ReviewStopCode } from '@rook/core'
import { Effect } from 'effect'
import { selectCandidates, sentence } from './assemble'
import { estimateText, makeContextBudget, tokensToBytes } from './context'
import { boundCandidate, correctedOf } from './candidates'
import { renderInventory } from './diff'
import { excerptsFor } from './excerpts'
import { checkModelConfig, describeError, modelLimits, replyCeiling, withModel } from './model'
import { importLinks, linkedOutline } from './relationships'
import { defaultBudget } from './policy'
import type { Budget } from './policy'
import type { Candidate, PullText, Verdict } from './prompts'
import {
  FINAL_VERDICT_TIGHT,
  VERIFIER_SYSTEM,
  changeOutline,
  fitDescription,
  groupPrompt,
  prDescription,
  verifierPrompt,
} from './prompts'
import { makeRun, setStage, usageOf } from './run'
import type { RunState } from './run'
import { ROUND_OUTPUT, hardCeiling } from './schedule'
import { sliceFile } from './slice'
import { makeReader, prepare } from './snapshot'
import {
  ReviewFailure,
  makeEngine,
  codeOf,
  FINISH_TOKENS,
  VERDICT_TOKENS,
  makeTalk,
  investigation,
  byDeadline,
} from './conversation'
import { validate, verify } from './verification'
import { DESCRIPTION_SHARE } from './coverage'

import type { ReviewInput } from './review'

/** What one claim needs from `verifyClaims`: the allowance a single verification may use. */
export interface ClaimAllowance {
  maxTokens: number
  maxRequests: number
  maxToolCalls: number
  wallSeconds: number
  maxTurns: number
}

export interface ClaimVerdict {
  verdict: Verdict['verdict'] | 'skipped' | 'error'
  reason: string
  /** A confirmation on another trigger than the claim states, which Rook would publish. */
  corrected?: true
  /** Reported input tokens, plus `estimatedTokens` when a request reported no usage. */
  inputTokens: number
  /** Reported output tokens. */
  outputTokens: number
  /**
   * What Rook charged for requests that reported no usage: their estimated input and the reply
   * limit. Counted in `inputTokens`, so a spending stop that adds the two never undercounts.
   */
  estimatedTokens?: number
}

/**
 * Tokens of one benchmark conversation. With a request that reported no usage the exact totals
 * are unknown: keep the reported part and add the estimate the scheduler charged for the rest.
 */
const chargedTokens = (run: RunState) => {
  const usage = usageOf(run)
  const known = usage.reported ?? {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
  }
  const estimated = Math.max(0, run.tokensSeen - known.inputTokens - known.outputTokens)
  return {
    inputTokens: known.inputTokens + estimated,
    outputTokens: known.outputTokens,
    ...(estimated ? { estimatedTokens: estimated } : null),
  }
}

/**
 * Manual benchmark only: send given claims straight to the verifier a review uses, each in a fresh
 * conversation with the same excerpts, diff and outline and a fixed allowance. No investigation and
 * no findings. Lets a benchmark measure how the verifier treats known defects and known non-defects.
 */
export const verifyClaims = (
  input: Pick<ReviewInput, 'cwd' | 'base' | 'head' | 'model'>,
  claims: ReadonlyArray<Candidate>,
  allowance: ClaimAllowance,
): Effect.Effect<Array<ClaimVerdict>, Error> =>
  Effect.gen(function* () {
    checkModelConfig(input.model)
    const snap = yield* prepare({ cwd: input.cwd, base: input.base, head: input.head })
    // As in a review: with broken repository settings Rook cannot tell which files are excluded,
    // so nothing is read for the model and nothing is sent.
    if (snap.policy.errors.length > 0) {
      return yield* Effect.fail(
        new ReviewFailure(
          `The repository review settings have errors, so Rook did not start. ${snap.policy.errors.map(sentence).join(' ')}`,
        ),
      )
    }
    const reader = makeReader(snap)
    const ctx = makeContextBudget(modelLimits(input.model), replyCeiling(input.model))
    const outline = changeOutline(snap, tokensToBytes(Math.min(1024, ctx.initialTarget * 0.1)))
    const diffBytes = Math.min(12_000, tokensToBytes(Math.floor(ctx.initialTarget * 0.25)))
    const excerptBytes = Math.min(6000, tokensToBytes(Math.floor(ctx.initialTarget * 0.15)))
    const out: Array<ClaimVerdict> = []
    for (const raw of claims) {
      const c = { ...raw, path: reader.normalize(raw.path) }
      const budget: Budget = { ...defaultBudget, ...allowance }
      const run = makeRun(budget)
      setStage(run, 'verification')
      const e = makeEngine(reader, run, ctx, input.model.apiKey)
      const hard = hardCeiling(budget, Date.now())
      const excerpts = yield* excerptsFor(snap, reader, c, c.evidence, excerptBytes)
      const prompt = verifierPrompt(
        c,
        reader.diffAround(c.path, c.line, diffBytes),
        outline,
        excerpts.text,
        snap.policy.settings.findLast((s) => s.key === 'language')?.value,
      )
      const promptTokens = estimateText(VERIFIER_SYSTEM) + estimateText(prompt)
      const tightTokens =
        Math.ceil(promptTokens + VERDICT_TOKENS + estimateText(FINAL_VERDICT_TIGHT)) +
        Math.min(ctx.limits.maxOutputTokens, ROUND_OUTPUT)
      const outcome = yield* Effect.result(
        verify(
          e,
          c,
          prompt,
          promptTokens,
          hard,
          tightTokens,
          excerpts.complete,
          allowance.maxTurns,
        ).pipe(
          withModel(input.model),
          byDeadline(hard.deadline, 'time limit reached during verification'),
        ),
      )
      const tokens = chargedTokens(run)
      if (outcome._tag === 'Failure') {
        out.push({
          verdict: 'error',
          reason: describeError(outcome.failure, input.model.apiKey),
          ...tokens,
        })
      } else if (outcome.success.kind === 'skipped') {
        out.push({ verdict: 'skipped', reason: outcome.success.reason, ...tokens })
      } else {
        const v = outcome.success.verdict
        const fixed = v.verdict === 'confirmed' ? correctedOf(v) : 'stated'
        out.push({
          // As in a review: a confirmation that names no usable trigger is not one.
          verdict: fixed === 'unusable' ? 'insufficient' : v.verdict,
          reason: v.reason.trim().slice(0, 600),
          ...(fixed !== 'stated' && fixed !== 'unusable' ? { corrected: true as const } : null),
          ...tokens,
        })
      }
    }
    return out
  }).pipe(Effect.mapError((error) => new Error(describeError(error, input.model.apiKey))))

/** A head line range of one changed file. */
export interface CodeSlice {
  path: string
  /** Lines at the head, inclusive. */
  start: number
  end: number
}

/** What one slice investigation may use. */
export interface SliceAllowance {
  maxTokens: number
  maxRequests: number
  maxToolCalls: number
  wallSeconds: number
  maxTurns: number
}

/** Stable standalone allowance for comparing slices across scheduler versions. */
export const SLICE_ALLOWANCE: SliceAllowance = {
  maxTokens: 130_000,
  maxRequests: 13,
  maxToolCalls: 17,
  wallSeconds: 300,
  maxTurns: 16,
}

export interface SliceInvestigation {
  /** Proposed candidates that passed the screening a review applies before verification. */
  candidates: Array<Candidate>
  /** Proposed candidates the screening set aside, with the reason. */
  setAside: ReviewResult['rejected']
  /** What ended the tool rounds or the answer early, when a limit did. */
  stopped?: ReviewStopCode
  /** The conversation failed. Candidates read from its unusable replies are still returned. */
  error?: string
  /** Compact descriptions of the reads that returned code. */
  reads: Array<string>
  requests: number
  toolCalls: number
  /** Reported input tokens, plus `estimatedTokens` when a request reported no usage. */
  inputTokens: number
  outputTokens: number
  estimatedTokens?: number
  /** Wall time of the conversation, without the Git preparation. */
  ms: number
}

/**
 * Manual benchmark only: one investigation conversation about one slice of a changed file, as a
 * review runs it for one group. Same preparation, settings from the trusted base, access rules,
 * prompts, tools, answer handling and candidate screening. No verification and no findings. Lets a
 * benchmark measure what the investigator proposes for a known place in minutes.
 */
export const investigateSlice = (
  input: Pick<ReviewInput, 'cwd' | 'base' | 'head' | 'model' | 'title' | 'description'>,
  slice: CodeSlice,
  allowance: SliceAllowance = SLICE_ALLOWANCE,
): Effect.Effect<SliceInvestigation, Error> =>
  Effect.gen(function* () {
    checkModelConfig(input.model)
    const snap = yield* prepare({
      cwd: input.cwd,
      base: input.base,
      head: input.head,
      budget: { ...defaultBudget, ...allowance },
    })
    // As in a review: with broken repository settings Rook cannot tell which files are excluded,
    // so nothing is read for the model and nothing is sent.
    if (snap.policy.errors.length > 0) {
      return yield* Effect.fail(
        new ReviewFailure(
          `The repository review settings have errors, so Rook did not start. ${snap.policy.errors.map(sentence).join(' ')}`,
        ),
      )
    }
    const reader = makeReader(snap)
    const path = reader.normalize(slice.path)
    // Only files the review itself would show: excluded and skipped ones are not in the snapshot.
    const file = snap.files.find((f) => f.path === path)
    const part = file ? sliceFile(file, slice.start, slice.end) : undefined
    if (!part) {
      return yield* Effect.fail(
        new ReviewFailure(
          `${path}:${slice.start}-${slice.end} holds no changed line of a reviewed file`,
        ),
      )
    }
    const budget = snap.policy.budget
    const run = makeRun(budget)
    const ctx = makeContextBudget(modelLimits(input.model), replyCeiling(input.model))
    const e = makeEngine(reader, run, ctx, input.model.apiKey)
    const about: PullText = {
      title: input.title,
      description: fitDescription(
        prDescription(input.description),
        Math.floor(ctx.initialTarget * DESCRIPTION_SHARE),
      ),
    }
    const outline = changeOutline(
      snap,
      tokensToBytes(Math.min(1024, Math.floor(ctx.initialTarget * 0.1))),
    )
    const prompt = groupPrompt(
      snap,
      about,
      { index: 1, total: 1, files: [part], inventory: renderInventory([part], []) },
      linkedOutline(importLinks(snap.files), [part], outline),
    )
    const startedAt = Date.now()
    const hard = hardCeiling(budget, startedAt)
    const talk = makeTalk(hard, allowance.maxTurns, 'investigating', FINISH_TOKENS, snap.files)
    const outcome = yield* Effect.result(
      investigation(e, prompt, talk, 1).pipe(withModel(input.model)),
    )
    const proposed = talk.reports.candidates
    const screened: Array<{ candidate: Candidate; invalid: string | undefined }> = []
    for (const raw of proposed) {
      const bound = boundCandidate(raw)
      const candidate = { ...bound, path: reader.normalize(bound.path) }
      screened.push({ candidate, invalid: yield* validate(snap, reader, candidate) })
    }
    const { accepted, rejected } = selectCandidates(
      screened,
      [],
      snap.policy.settings.findLast((s) => s.key === 'profile')?.value === 'quiet',
    )
    const stopped = outcome._tag === 'Success' ? outcome.success.stopped : codeOf(outcome.failure)
    return {
      candidates: accepted,
      setAside: rejected,
      ...(stopped ? { stopped } : null),
      ...(outcome._tag === 'Failure'
        ? { error: describeError(outcome.failure, input.model.apiKey) }
        : null),
      reads: [...talk.scope.reads],
      requests: run.requests,
      toolCalls: run.toolCalls,
      ...chargedTokens(run),
      ms: Date.now() - startedAt,
    } satisfies SliceInvestigation
  }).pipe(Effect.mapError((error) => new Error(describeError(error, input.model.apiKey))))
