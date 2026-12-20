// Mutable per-run accounting: budgets across investigation and verification, usage, progress.
import type {
  Progress,
  ReviewDiagnostics,
  ReviewStage,
  ReviewStopCode,
  StageUsage,
  ReviewResult,
} from '@rook/core'
import type { Response } from 'effect/ai'
import type { Budget } from './policy'

export class BudgetExceeded extends Error {
  override readonly name = 'BudgetExceeded'
}

export interface RunState {
  budget: Budget
  /** Size estimate for this change, before any opted-in independent read. */
  target: Budget
  stage: ReviewStage
  diagnostics: ReviewDiagnostics
  accounted: { requests: number; toolCalls: number }
  requests: number
  toolCalls: number
  /** Reported tokens plus a conservative scheduling charge for missing usage. */
  tokensSeen: number
  progress: (p: Progress) => void
}

const emptyUsage = (): StageUsage => ({
  requests: 0,
  toolCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
})

export const makeRun = (
  budget: Budget,
  onProgress?: (p: Progress) => void,
  target = budget,
): RunState => ({
  budget,
  target,
  stage: 'investigation',
  diagnostics: {
    stages: { investigation: emptyUsage(), synthesis: emptyUsage(), verification: emptyUsage() },
    stops: [],
  },
  accounted: { requests: 0, toolCalls: 0 },
  requests: 0,
  toolCalls: 0,
  tokensSeen: 0,
  progress: (p) => {
    try {
      onProgress?.(p)
    } catch {
      // Progress consumers must never break a review.
    }
  },
})

/** Stages run sequentially. Count all attempted calls, even provider errors and retries
 * that supply no response. Only count tokens actually reported by successful responses. */
function accountCalls(run: RunState) {
  const stage = run.diagnostics.stages[run.stage]
  stage.requests += run.requests - run.accounted.requests
  stage.toolCalls += run.toolCalls - run.accounted.toolCalls
  run.accounted.requests = run.requests
  run.accounted.toolCalls = run.toolCalls
}

export function setStage(run: RunState, stage: ReviewStage) {
  accountCalls(run)
  run.stage = stage
}

export function noteStop(run: RunState, code: ReviewStopCode) {
  const { stops } = run.diagnostics
  if (!stops.some((item) => item.stage === run.stage && item.code === code)) {
    stops.push({ stage: run.stage, code })
  }
}

export function diagnosticsOf(run: RunState): ReviewDiagnostics {
  accountCalls(run)
  return structuredClone(run.diagnostics)
}

/** Whether another model request fits the request and token budgets. */
export const canRequest = (run: RunState) =>
  run.requests < run.budget.maxRequests && run.tokensSeen < run.budget.maxTokens

export const recordUsage = (
  run: RunState,
  usage: Response.Usage | undefined,
  estimatedInput = 0,
  outputLimit = 0,
) => {
  run.requests++
  const input = usage?.inputTokens.total
  const output = usage?.outputTokens.total
  const stage = run.diagnostics.stages[run.stage]
  if (stage.reported || input === undefined || output === undefined) {
    const prior = stage.reported ?? stage
    stage.reported = {
      inputTokens: (prior.inputTokens ?? 0) + (input ?? 0),
      outputTokens: (prior.outputTokens ?? 0) + (output ?? 0),
      missingRequests:
        (stage.reported?.missingRequests ?? 0) +
        (input === undefined || output === undefined ? 1 : 0),
    }
  }
  stage.inputTokens =
    input === undefined || stage.inputTokens === null ? null : stage.inputTokens + input
  stage.outputTokens =
    output === undefined || stage.outputTokens === null ? null : stage.outputTokens + output
  const before = run.tokensSeen
  run.tokensSeen += (input ?? estimatedInput) + (output ?? outputLimit)
  if (
    before < run.target.maxTokens &&
    run.tokensSeen >= run.target.maxTokens &&
    run.target.maxTokens < run.budget.maxTokens
  ) {
    run.progress({
      phase: run.stage === 'verification' ? 'verifying' : 'investigating',
      message: `This review reached its estimate and is still finding code to check. The limit is ${run.budget.maxTokens.toLocaleString('en-US')} tokens`,
    })
  }
}

// Keep every reported token even across a failed request, but never report a
// lower bound as an exact total.
export const usageOf = (run: RunState): ReviewResult['usage'] => {
  let inputTokens = 0,
    outputTokens = 0,
    missingRequests = 0
  for (const stage of Object.values(run.diagnostics.stages)) {
    const known = stage.reported ?? stage
    inputTokens += known.inputTokens ?? 0
    outputTokens += known.outputTokens ?? 0
    missingRequests += stage.reported?.missingRequests ?? 0
  }
  const toolCalls = run.toolCalls
  if (!missingRequests) {
    return { inputTokens, outputTokens, toolCalls }
  }
  return {
    inputTokens: null,
    outputTokens: null,
    toolCalls,
    ...(inputTokens || outputTokens
      ? { reported: { inputTokens, outputTokens, missingRequests } }
      : null),
  }
}
