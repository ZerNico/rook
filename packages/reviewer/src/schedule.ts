// Plan once from the change. Dispatch serially against actual spend. A job never
// renegotiates its limits, even when a provider rejects a request or cuts a reply.
import type { ReviewStopCode } from '@rook/core'
import type { Budget } from './policy'

/** Base allowance for ordinary changes before size scaling. */
export const standardPass = {
  maxTokens: 600_000,
  wallSeconds: 600,
  maxRequests: 60,
  maxToolCalls: 80,
}
export type AdaptiveKey = keyof typeof standardPass
export const adaptiveKeys: ReadonlyArray<AdaptiveKey> = [
  'maxTokens',
  'wallSeconds',
  'maxRequests',
  'maxToolCalls',
]

/** Size from the filtered inventory and usable input cap. Allow repeated
 * context, tool results and verification. Round to stable 100k-token tiers.
 * `limits` already includes operator, remaining-chain and trusted repo caps. */
export function sizePass(
  limits: Budget,
  inventoryTokens: number,
  files: number,
  keys: ReadonlyArray<AdaptiveKey>,
  maxInputTokens = Infinity,
): Budget {
  // Each group is its own conversation, and every tool round re-sends the
  // history so far. Cost follows groups x rounds x request size, which a small
  // window multiplies even for a small change. Observed runs use 4 to 5 rounds
  // per group. Allow six and include the historical 35% overhead for checks and retries.
  const groupTokens = Math.min(24_576, maxInputTokens * 0.55)
  const groups = Math.max(1, Math.ceil(inventoryTokens / groupTokens))
  const perRequest = Math.min(maxInputTokens, groupTokens + 12_000)
  const conversations = (groups * ROUNDS_PER_GROUP * perRequest) / 0.65
  const demand = Math.max(
    standardPass.maxTokens,
    Math.ceil(Math.max(inventoryTokens * 4.5, files * 4000, conversations) / 100_000) * 100_000,
  )
  const factor = demand / standardPass.maxTokens
  const budget = { ...limits }
  for (const key of keys) {
    budget[key] = Math.min(limits[key], Math.round(standardPass[key] * factor))
  }
  return budget
}

const ROUNDS_PER_GROUP = 6
/** Expected output of a tool round and of a final answer, capped by the model limit. */
export const ROUND_OUTPUT = 512
export const FINAL_OUTPUT = 2048
/** Expected history growth per tool round before any round was observed. */
export const INITIAL_GROWTH = 2000

/** Absolute ceilings against the run's counters: requests, tool calls, tokens seen, clock. */
export interface Ceiling {
  requests: number
  toolCalls: number
  tokens: number
  deadline: number
}

export interface Usage {
  requests: number
  toolCalls: number
  tokens: number
  now: number
}

export const hardCeiling = (budget: Budget, startedAt: number): Ceiling => ({
  requests: budget.maxRequests,
  toolCalls: budget.maxToolCalls,
  tokens: budget.maxTokens,
  deadline: startedAt + budget.wallSeconds * 1000,
})

/** An operator who enabled a second read gets up to half a standard pass
 * of headroom after the required work. Freeze this once for all independent
 * groups and their checks. Never add to a larger remaining estimate or cap. */
export const independentCeiling = (target: Ceiling, hard: Ceiling, used: Usage): Ceiling => ({
  requests: Math.min(
    hard.requests,
    Math.max(target.requests, used.requests + standardPass.maxRequests / 2),
  ),
  toolCalls: Math.min(
    hard.toolCalls,
    Math.max(target.toolCalls, used.toolCalls + standardPass.maxToolCalls / 2),
  ),
  tokens: Math.min(hard.tokens, Math.max(target.tokens, used.tokens + standardPass.maxTokens / 2)),
  deadline: Math.min(
    hard.deadline,
    Math.max(target.deadline, used.now + (standardPass.wallSeconds * 1000) / 2),
  ),
})

/** Remaining room under a ceiling. */
export const leftUnder = (c: Ceiling, u: Usage) => ({
  requests: c.requests - u.requests,
  toolCalls: c.toolCalls - u.toolCalls,
  tokens: c.tokens - u.tokens,
  ms: c.deadline - u.now,
})

// A read includes the answer and any format or provider retries. Checks get
// smaller prompts and fewer turns. All numbers are limits, not allocations.
export const READ = {
  minimumRequests: 2,
  minimumTools: 2,
  requests: 20,
  toolCalls: 40,
  tokens: 1_000_000,
  ms: 600_000,
}
export const CHECK = {
  minimumRequests: 1,
  minimumTools: 0,
  requests: 10,
  toolCalls: 16,
  tokens: 256_000,
  ms: 300_000,
}

/** Leave room for a read and verdict per claim. For primary work, protect a
 * small fixed number of checks even before we know what the reads will find.
 * Optional work must leave the entire estimate, or not run at all. */
export const beforeChecks = (
  hard: Ceiling,
  start: number,
  checks: number,
  tokens: number,
  optional = false,
): Ceiling => {
  const keep = (amount: number, available: number, divisor = 3) =>
    optional ? amount : Math.min(amount, Math.floor(available / divisor))
  return {
    requests: hard.requests - keep(2 * checks, hard.requests),
    toolCalls: hard.toolCalls - keep(3 * checks, hard.toolCalls),
    // A check resends a short excerpt, not the whole grouped patch.
    tokens: hard.tokens - keep(checks * tokens, hard.tokens, 8),
    deadline: hard.deadline - keep(checks * 60_000, hard.deadline - start),
  }
}

/** Freeze one job's absolute limits. Split what remains among the jobs that
 * can still start. The next job can use whatever this one didn't spend. A
 * read needs two requests, a verdict can use one if all evidence is present. */
export function jobCeiling(
  limit: Ceiling,
  u: Usage,
  cap: typeof READ,
  jobs: number,
  minimumTokens: number,
  requestMs: number,
): Ceiling {
  const left = leftUnder(limit, u)
  const requests = cap.minimumRequests
  const ms = Math.ceil(requestMs * requests)
  const count = Math.max(
    1,
    Math.min(
      jobs,
      Math.floor(left.requests / requests),
      Math.floor(left.tokens / Math.max(1, minimumTokens)),
      Math.floor(left.ms / Math.max(1, ms)),
    ),
  )
  // Give indivisible spare requests to the front of the severity queue.
  const share = (remaining: number, max: number, min: number) =>
    Math.min(remaining, max, Math.max(min, Math.ceil(remaining / count)))
  // If one call per remaining group still fits, protect it. A direct
  // assessment needs no tool round, even when token estimates are high.
  const requestCap =
    cap === READ && jobs <= left.requests
      ? Math.min(cap.requests, left.requests - jobs + 1)
      : cap.requests
  return {
    requests: u.requests + share(left.requests, requestCap, requests),
    toolCalls: u.toolCalls + share(left.toolCalls, cap.toolCalls, cap.minimumTools),
    tokens: u.tokens + share(left.tokens, cap.tokens, minimumTokens),
    deadline: u.now + share(left.ms, cap.ms, ms),
  }
}

/** Projected cost of one more tool round and of the final answer that must follow it. */
export interface RoundCosts {
  /** Estimated tokens of the next tool-round request (input and output). */
  round: number
  /** Estimated tokens of the final answer after that round. */
  final: number
  /** Average duration of one request so far. */
  requestMs: number
}

/**
 * Whether one more tool round fits under the ceiling while keeping room for the final answer.
 * Returns the limiting code when it does not.
 */
export const roundStop = (
  c: Ceiling,
  u: Usage,
  costs: RoundCosts,
  turn: number,
  maxTurns: number,
): ReviewStopCode | undefined => {
  const left = leftUnder(c, u)
  if (turn >= maxTurns) {
    return 'turns'
  }
  if (left.requests < 2) {
    return 'requests'
  }
  if (left.toolCalls < 1) {
    return 'tools'
  }
  if (left.tokens < costs.round + costs.final) {
    return 'tokens'
  }
  if (left.ms < 2 * costs.requestMs) {
    return 'time'
  }
  return undefined
}

/** Rough count of tool rounds still affordable, for telling the model how to plan. */
export const roundsLeft = (
  c: Ceiling,
  u: Usage,
  costs: RoundCosts,
  growth: number,
  turnsLeft: number,
) => {
  const left = leftUnder(c, u)
  const byTokens = Math.floor((left.tokens - costs.final) / Math.max(1, costs.round + growth))
  const byTime =
    costs.requestMs > 0 ? Math.floor(left.ms / costs.requestMs) - 1 : Number.POSITIVE_INFINITY
  return Math.max(0, Math.min(turnsLeft, left.requests - 1, left.toolCalls, byTokens + 1, byTime))
}

/**
 * Largest estimated initial prompt (system, user content and tools) whose smallest useful run, one
 * tool round and the final answer after it, costs at most `tokens` at the given calibration.
 * Mirrors the round and answer projections used while the conversation runs.
 */
export const affordablePrompt = (
  tokens: number,
  calibration: number,
  extra: { toolTokens: number; finalTokens: number; maxOutputTokens: number },
) => {
  const output =
    Math.min(extra.maxOutputTokens, ROUND_OUTPUT) + Math.min(extra.maxOutputTokens, FINAL_OUTPUT)
  const fixed = extra.toolTokens + INITIAL_GROWTH + extra.finalTokens
  const room = (tokens - output - 128) / Math.max(1, calibration) - fixed
  return Number.isFinite(room) ? Math.max(0, Math.floor(room / 2)) : Number.MAX_SAFE_INTEGER
}
