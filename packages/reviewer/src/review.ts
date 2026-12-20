// The review pipeline shared by CLI and server. Coverage, open claims and reporting have separate limits.
import type { Finding, Progress, ReviewCoverage, ReviewResult } from '@rook/core'
import { Effect } from 'effect'
import {
  SEVERITY_RANK,
  changedLinesOf,
  completion,
  coverageOf,
  followUpSummary,
  plural,
  sameFinding,
  sentence,
  summaryOf,
  walkthroughOf,
} from './assemble'
import { estimateText, makeContextBudget } from './context'
import { checkpointOf } from './checkpoint'
import type { ReviewCheckpoint } from './checkpoint'
import { compareFindings, creditReused, planMemory } from './memory'
import type { ReviewMemory } from './memory'
import { renderInventory } from './diff'
import type { AddressedProof, AddressedProofs, Baseline } from './follow-up'
import {
  checkModelConfig,
  describeError,
  modelLimits,
  normalizeBaseUrl,
  replyCeiling,
  withModel,
} from './model'
import type { ModelConfig } from './model'
import { DEFAULT_SUMMARY_PLACEHOLDER, defaultBudget } from './policy'
import type { Budget, ReviewLearning } from './policy'
import type { Investigation } from './prompts'
import { diagnosticsOf, makeRun, noteStop, setStage, usageOf } from './run'
import type { RunState } from './run'
import { adaptiveKeys, sizePass, standardPass } from './schedule'
import type { AdaptiveKey } from './schedule'
import { admitLearnings, makeReader, prepare } from './snapshot'
import type { Snapshot } from './snapshot'
import { ReviewFailure, makeEngine } from './conversation'
import { VERIFY_TIME_MARGIN, verifyQueue, checkPriorFindings } from './verification'
import { tokenCount, coverChange, explore } from './coverage'

export interface ReviewInput {
  cwd: string
  base: string
  head: string
  title?: string
  /**
   * The pull request description, read when the run starts and never stored. Untrusted. Rook
   * bounds and redacts it and shows it to investigation and synthesis only, as claims to check.
   */
  description?: string
  model: ModelConfig
  previous?: Array<Finding>
  /** Only scheduled reviews are subject to trusted automatic-review opt-outs. */
  automatic?: boolean
  /**
   * Server only: an explicit request that may still reuse `baseline`, like a scheduled run. It
   * never turns on the automatic opt-outs.
   */
  reuseBaseline?: boolean
  baseline?: Baseline
  onMemory?: (memory: ReviewMemory) => void
  /** Server only: earlier findings this run verified as fixed, with where it checked. */
  onProofs?: (proofs: AddressedProofs) => void
  onProgress?: (p: Progress) => void
  onContext?: (c: { diff: string; policy: Array<string> }) => void
  /** Server only: the learnings this run sends to the model, with how many didn't fit. */
  onLearnings?: (used: { ids: Array<string>; omitted: number }) => void
}

export interface ReviewOptions {
  /** Operator filters only narrow trusted repository scope. */
  pathFilters?: ReadonlyArray<string>
  /** Server only: enabled learnings for this repository. Guidance, never access or coverage. */
  learnings?: ReadonlyArray<ReviewLearning>
  /** Internal, never accepted from an HTTP client. A continuation has a fresh per-pass budget. */
  resume?: ReviewCheckpoint
  onCheckpoint?: (checkpoint: ReviewCheckpoint) => void
  /** Local benchmark accounting, including failed attempts. No model or repository text. */
  onUsage?: (usage: ReviewResult['usage'], chargedTokens: number, requests: number) => void
  /** Operator budget. Repository policy can only reduce it. */
  budget?: Partial<Budget>
  /** Which server-provided ceilings are defaults, not explicit overrides. */
  adaptive?: ReadonlyArray<AdaptiveKey>
  /** Investigation turns before the model must answer. */
  maxInvestigationTurns?: number
  /** Turns per verification before a verdict is required. */
  maxVerificationTurns?: number
}

const runReview = (input: ReviewInput, options: ReviewOptions, startedAt: number) =>
  Effect.gen(function* () {
    const baseBudget: Budget = { ...defaultBudget, ...options.budget }
    const progress0 = makeRun(baseBudget, input.onProgress).progress
    progress0({ phase: 'preparing', message: 'Reading the commits and repository settings' })
    const snap = yield* prepare({
      cwd: input.cwd,
      base: input.base,
      head: input.head,
      budget: baseBudget,
      baseline: input.automatic || input.reuseBaseline ? input.baseline : undefined,
      pathFilters: options.pathFilters,
      ...(options.learnings?.length ? { learnings: options.learnings } : null),
      continuation:
        options.onCheckpoint || options.resume
          ? {
              profile: JSON.stringify([
                normalizeBaseUrl(input.model.baseUrl),
                input.model.model.trim(),
              ]),
              resume: options.resume,
            }
          : undefined,
    })
    try {
      input.onContext?.({ diff: snap.unifiedDiff, policy: snap.policyLines })
      if (snap.policy.learnings?.length) {
        const { admitted, omitted } = admitLearnings(
          snap.policy.learnings,
          snap.files.map((f) => f.path),
        )
        input.onLearnings?.({ ids: admitted.map((l) => l.id), omitted })
      }
    } catch {
      // Context consumers must never break a review.
    }
    if (snap.policy.errors.length > 0) {
      return yield* Effect.fail(
        new ReviewFailure(
          `The repository review settings have errors, so Rook did not start. ${snap.policy.errors.map(sentence).join(' ')}`,
        ),
      )
    }
    // The poller only starts an automatic run with automatic reviews off when the description
    // carries the configured keyword.
    if (
      input.automatic &&
      snap.policy.settings.findLast((s) => s.key === 'autoReview')?.value === 'false' &&
      !snap.policy.settings.findLast((s) => s.key === 'descriptionKeyword')?.value.trim()
    ) {
      const message =
        'The target branch turns off automatic reviews. Request a review manually to run one.'
      progress0({ phase: 'incomplete', message })
      return {
        summary: message,
        walkthrough: [],
        findings: [],
        rejected: [],
        skipped: [],
        complete: false,
        usage: { inputTokens: 0, outputTokens: 0, toolCalls: 0 },
      } satisfies ReviewResult
    }
    const keys =
      options.adaptive ?? adaptiveKeys.filter((key) => options.budget?.[key] === undefined)
    // The remaining diff skews toward the hardest files. A continuation is
    // still part of the original change. Keep its demand estimate, not the
    // previous allowance: current limits and the remaining chain cap must win.
    const inventoryTokens = Math.max(estimateText(snap.inventory), snap.pass?.inventoryTokens ?? 0)
    if (snap.pass) {
      snap.pass.inventoryTokens = inventoryTokens
    }
    const budget = sizePass(
      snap.policy.budget,
      inventoryTokens,
      Math.max(snap.files.length, options.resume?.totalFiles ?? 0),
      keys,
      modelLimits(input.model).maxInputTokens,
    )
    const run = makeRun(snap.policy.budget, input.onProgress, budget)
    if (budget.maxTokens > standardPass.maxTokens && keys.includes('maxTokens')) {
      run.progress({
        phase: 'preparing',
        message: `Large change, so the estimate for this pass is ${tokenCount(budget.maxTokens)} tokens, ${budget.maxRequests} requests and ${budget.maxToolCalls} tool calls`,
      })
    }
    if ((input.automatic || input.reuseBaseline) && input.baseline) {
      const focus = snap.followUp
      run.progress({
        phase: 'preparing',
        message: focus
          ? `Follow-up since ${focus.head.slice(0, 7)}. ${plural(focus.touched.size, 'file')} changed, ${focus.recheck.size} with earlier findings.`
          : 'No earlier review to compare against, so Rook is reviewing the whole pull request.',
      })
    }
    const skipped = snap.skipped.map(({ path, reason }) => ({ path, reason }))
    const coverageComplete = !snap.skipped.some((s) => s.incomplete)
    if (snap.files.length === 0 && !snap.pass?.pending.length) {
      if (snap.pass) {
        options.onCheckpoint?.(checkpointOf(snap.pass, [], [], [], coverageComplete))
      }
      if (!coverageComplete) {
        noteStop(run, 'coverage')
      }
      run.progress({
        phase: coverageComplete ? 'completed' : 'incomplete',
        message: 'No changes to review',
      })
      return {
        summary: coverageComplete
          ? 'No changes are left to review after applying the repository settings.'
          : 'None of the changes fit within the configured size limits.',
        walkthrough: [],
        findings: [],
        rejected: [],
        skipped,
        complete: coverageComplete,
        usage: usageOf(run),
        diagnostics: diagnosticsOf(run),
      } satisfies ReviewResult
    }
    const remainingMs = run.budget.wallSeconds * 1000 - (Date.now() - startedAt)
    return yield* inference(snap, run, input, options, skipped, coverageComplete, startedAt).pipe(
      withModel(input.model),
      Effect.timeoutOrElse({
        duration: Math.max(1, remainingMs),
        orElse: () =>
          Effect.fail(
            new ReviewFailure(
              `The review ran past its time limit of ${run.budget.wallSeconds} seconds`,
            ),
          ),
      }),
      Effect.ensuring(
        Effect.sync(() => {
          try {
            options.onUsage?.(usageOf(run), run.tokensSeen, run.requests)
          } catch {
            // Observers cannot change a review or mask its original failure.
          }
        }),
      ),
    )
  })

const inference = (
  original: Snapshot,
  run: RunState,
  input: ReviewInput,
  options: ReviewOptions,
  skipped: ReviewResult['skipped'],
  coverageComplete: boolean,
  startedAt: number,
) =>
  Effect.gen(function* () {
    setStage(run, 'investigation')
    const reader = makeReader(original)
    const plan = yield* planMemory(
      original,
      reader,
      JSON.stringify([normalizeBaseUrl(input.model.baseUrl), input.model.model.trim()]),
      Boolean(input.automatic || input.reuseBaseline),
      input.baseline,
    )
    const reused = new Set(plan.reused.map((f) => f.path))
    const work = original.files.filter((f) => !reused.has(f.path))
    // The pinned diff and tools still cover the entire PR. Only the initial
    // investigation inventory shrinks; reused files never earn fresh anchors.
    const snap: Snapshot = reused.size
      ? { ...original, files: work, inventory: renderInventory(work, original.skipped) }
      : original
    if (reused.size) {
      run.progress({
        phase: 'investigating',
        message: `Reusing ${plural(reused.size, 'unchanged file')} from the last complete review and checking ${plural(work.length, 'changed or affected file')}`,
      })
    }
    const budget = run.budget
    const ctx = makeContextBudget(modelLimits(input.model), replyCeiling(input.model))
    const e = makeEngine(reader, run, ctx, input.model.apiKey)
    const workPlan = yield* coverChange(e, snap, input, options, coverageComplete, startedAt)
    const { done, failed, orphans, planned, multi, optional, diffBytes } = workPlan
    const covered = coverageOf(snap.files, done, failed)
    const queue = verifyQueue(e, snap, workPlan, input, options)
    yield* queue.enqueue([
      ...(snap.pass?.pending.map((job) => job.candidate) ?? []),
      ...done.flatMap((d) => d.final.candidates),
      ...orphans,
    ])
    yield* queue.drain()
    const { confirmed, rejected, pending, checked } = queue
    let synthesis: Investigation | undefined
    if (
      coverageComplete &&
      !failed.length &&
      planned > 0 &&
      covered.groupsCompleted === planned &&
      covered.reviewedLines === covered.changedLines &&
      !pending.length &&
      checked.length < budget.maxVerifications
    ) {
      const extra = yield* explore(e, snap, workPlan, queue)
      synthesis = extra.synthesis
      yield* queue.drain(extra.limit)
    }
    confirmed.sort((a, b) => SEVERITY_RANK[a.finding.severity] - SEVERITY_RANK[b.finding.severity])
    const kept: typeof confirmed = []
    for (const entry of confirmed) {
      const { finding } = entry
      // Corrections can make two unrelated proposals converge. Compare the
      // failure we will publish, not the investigator's original hypothesis.
      if (kept.some((prior) => sameFinding(prior.finding, finding))) {
        rejected.push({ title: finding.title, reason: 'Duplicate of another confirmed finding' })
      } else if (kept.length >= budget.maxFindings) {
        rejected.push({
          title: finding.title,
          reason: 'Left out because the finding limit was reached',
        })
      } else {
        kept.push(entry)
      }
    }
    const findings = kept.map((entry) => entry.finding)
    const unverified = pending.length
    const reusedLines = changedLinesOf(plan.reused)
    const coverage: ReviewCoverage = {
      groupsPlanned: planned,
      groupsCompleted: covered.groupsCompleted,
      filesPlanned: original.files.length,
      filesCompleted: covered.filesCompleted + reused.size,
      changedLines: covered.changedLines + reusedLines,
      reviewedLines: covered.reviewedLines + reusedLines,
      contextRetries: ctx.retries,
      contextWindowTokens: ctx.limits.contextWindowTokens,
      ...(unverified ? { unverified } : null),
      ...(reusedLines ? { reusedLines } : null),
    }
    const { complete, notes } = completion({
      done,
      failed,
      coverage,
      multi,
      coverageComplete,
      unverified,
    })
    const comparison = compareFindings(original, plan, findings, complete)
    const followUp = comparison?.followUp
    let proofs: Array<AddressedProof> = []
    if (comparison) {
      proofs = yield* checkPriorFindings(
        e,
        original,
        comparison.followUp,
        comparison.rechecks,
        optional,
        {
          slots: budget.maxVerifications - checked.length,
          complete,
          maxTurns: options.maxVerificationTurns ?? 6,
          diffBytes,
          deadline: optional.deadline - run.target.wallSeconds * 1000 * VERIFY_TIME_MARGIN,
        },
      )
    }
    const retained = plan.previous?.walkthrough.filter((w) => reused.has(w.path)) ?? []
    const summary = summaryOf({
      synthesis,
      parts: done.map((d) => d.final),
      incomplete: notes,
      // Trusted summary instructions ask for their own format, so keep the model's text.
      grouped: !snap.policy.settings.some((s) => s.key === 'summaryInstructions' && s.value),
    })
    const carried = Array.from(new Set(retained.map((w) => w.description.trim()).filter(Boolean)))
      .slice(0, 3)
      .join(' ')
      .slice(0, 400)
    const placement = snap.policy.settings.findLast((s) => s.key === 'summaryPlacement')?.value
    const placeholder =
      snap.policy.settings.findLast((s) => s.key === 'summaryPlaceholder')?.value ??
      DEFAULT_SUMMARY_PLACEHOLDER
    const result: ReviewResult = {
      ...(placement === 'description' || placement === 'off' || placement === 'walkthrough'
        ? { summaryPlacement: placement }
        : null),
      ...(placeholder ? { summaryPlaceholder: placeholder } : null),
      changeMap: plan.map,
      ...(followUp ? { followUp } : null),
      summary: reused.size ? followUpSummary(summary, carried) : summary,
      walkthrough: walkthroughOf(
        [
          ...retained,
          ...done.flatMap((d) => d.final.walkthrough),
          ...(synthesis?.walkthrough ?? []),
        ],
        new Set(original.files.map((f) => f.path)),
        reader.normalize,
        Math.max(100, budget.maxFiles),
      ),
      findings,
      rejected,
      skipped: [...skipped, ...covered.uncovered],
      complete,
      coverage,
      usage: usageOf(run),
      diagnostics: diagnosticsOf(run),
    }
    if (complete && plan.memory) {
      input.onMemory?.(plan.memory)
    }
    if (complete && followUp && proofs.length) {
      input.onProofs?.({
        previousId: followUp.previousId,
        previousHead: followUp.head,
        head: snap.head,
        findings: proofs,
      })
    }
    if (snap.pass) {
      creditReused(original, plan)
      const checkpoint = checkpointOf(
        snap.pass,
        snap.files,
        done,
        pending,
        complete,
        kept.map((entry) => entry.candidate),
      )
      if (complete && checkpoint.completedFiles !== checkpoint.totalFiles) {
        return yield* Effect.fail(
          new ReviewFailure(
            'The coverage records from earlier passes do not add up. Start a new review.',
          ),
        )
      }
      options.onCheckpoint?.(checkpoint)
    }
    const setAside = rejected.length - unverified
    run.progress({
      phase: complete ? 'completed' : 'incomplete',
      message: [
        `${complete ? 'Review finished' : 'Review incomplete'} with ${plural(findings.length, 'finding')}`,
        unverified ? `${unverified} pending verification` : '',
        setAside ? `${setAside} set aside` : '',
      ]
        .filter(Boolean)
        .join(' · '),
    })
    return result
  })

/** Review merge-base(base, head)..head. Fails rather than returning a partial result as clean. */
export const reviewWith = (
  input: ReviewInput,
  options: ReviewOptions = {},
): Effect.Effect<ReviewResult, Error> =>
  Effect.suspend(() => {
    try {
      checkModelConfig(input.model)
    } catch (error) {
      return Effect.fail(new Error(describeError(error)))
    }
    const startedAt = Date.now()
    const wallSeconds = options.budget?.wallSeconds ?? defaultBudget.wallSeconds
    return runReview(input, options, startedAt).pipe(
      // Outer bound covering Git preparation too; inference gets the (possibly reduced) remainder.
      Effect.timeoutOrElse({
        duration: wallSeconds * 1000,
        orElse: () =>
          Effect.fail(
            new ReviewFailure(`The review ran past its time limit of ${wallSeconds} seconds`),
          ),
      }),
      Effect.tapError(() =>
        Effect.sync(() => {
          try {
            input.onProgress?.({ phase: 'failed', message: 'Review failed' })
          } catch {
            // ignore
          }
        }),
      ),
      Effect.mapError((error) => new Error(describeError(error, input.model.apiKey))),
    )
  })

export const review = (input: ReviewInput): Effect.Effect<ReviewResult, Error> => reviewWith(input)
