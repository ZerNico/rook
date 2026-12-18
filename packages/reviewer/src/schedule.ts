// Deterministic budget policy: how much of each hard limit investigation may spend, how much is
// kept back so candidates can be finalized and independently verified, and whether one more tool
// round still leaves room for the answer that must follow it. Plain arithmetic, no I/O.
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
  // per group, so plan for 6, inside investigation's initial share.
  const groupTokens = Math.min(24_576, maxInputTokens * 0.55)
  const groups = Math.max(1, Math.ceil(inventoryTokens / groupTokens))
  const perRequest = Math.min(maxInputTokens, groupTokens + 12_000)
  const conversations = (groups * ROUNDS_PER_GROUP * perRequest) / INVESTIGATION_SHARE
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

/** Each growth of an incomplete review raises its adaptive limits by this factor. */
export const GROWTH_FACTOR = 1.5

const STOP_KEY: Partial<Record<ReviewStopCode, AdaptiveKey>> = {
  tokens: 'maxTokens',
  requests: 'maxRequests',
  tools: 'maxToolCalls',
  time: 'wallSeconds',
}

/**
 * The next size of a pass that is still finding code to review: every adaptive limit raised by
 * GROWTH_FACTOR, never past `ceiling` (the operator, chain and repository limits sizing started
 * from). Undefined when the limit that stopped work, or every adaptive limit, is already there.
 */
export const growBudget = (
  budget: Budget,
  ceiling: Budget,
  keys: ReadonlyArray<AdaptiveKey>,
  stop?: ReviewStopCode,
): Budget | undefined => {
  const limiting = stop === undefined ? undefined : STOP_KEY[stop]
  if (stop !== undefined && (limiting === undefined || !keys.includes(limiting))) {
    return undefined
  }
  const next = { ...budget }
  for (const key of keys) {
    next[key] = Math.min(
      ceiling[key],
      Math.max(budget[key], Math.ceil(budget[key] * GROWTH_FACTOR)),
    )
  }
  const grew = limiting ? next[limiting] > budget[limiting] : keys.some((k) => next[k] > budget[k])
  return grew ? next : undefined
}

/** Tool rounds a group is planned to need when sizing the default budget. */
export const ROUNDS_PER_GROUP = 6

/** Initial share; adaptivePool can release unused verification headroom. */
export const INVESTIGATION_SHARE = 0.65
/** Upper bound on what is held back for verification, as a share of each hard limit. */
export const VERIFICATION_SHARE = 0.35
/** Candidates verification is planned for before any are known. */
export const EXPECTED_CANDIDATES = 5
/** One bounded tool round plus a verdict. */
export const VERIFY_REQUESTS = 2
export const VERIFY_TOOL_CALLS = 3
/** Expected output of a tool round and of a final structured answer, capped by the model limit. */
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

/** What verifying `slots` candidates is expected to need, capped by the verification share. */
export const verificationReserve = (
  budget: Budget,
  slots: number,
  perCandidateTokens: number,
): Omit<Ceiling, 'deadline'> & { ms: number } => {
  const n = Math.max(0, Math.min(slots, budget.maxVerifications))
  if (n === 0) {
    return { requests: 0, toolCalls: 0, tokens: 0, ms: 0 }
  }
  return {
    // At least one request, so even a tiny budget can ask for an excerpt-only verdict.
    requests: Math.min(
      Math.max(1, Math.floor(budget.maxRequests * VERIFICATION_SHARE)),
      n * VERIFY_REQUESTS,
    ),
    toolCalls: Math.min(
      Math.floor(budget.maxToolCalls * VERIFICATION_SHARE),
      n * VERIFY_TOOL_CALLS,
    ),
    tokens: Math.min(Math.floor(budget.maxTokens * VERIFICATION_SHARE), n * perCandidateTokens),
    ms: budget.wallSeconds * 1000 * Math.min(VERIFICATION_SHARE, 0.1 * n),
  }
}

/** Ceiling for all investigation parts together: the explicit share, never the reserve. */
export const investigationCeiling = (
  budget: Budget,
  startedAt: number,
  perCandidateTokens: number,
): Ceiling => {
  const reserve = verificationReserve(budget, EXPECTED_CANDIDATES, perCandidateTokens)
  const share = (n: number) => Math.floor(n * INVESTIGATION_SHARE)
  return {
    // Two requests (one tool round and the answer) when the budget has them at all.
    requests: Math.max(
      Math.min(2, budget.maxRequests),
      Math.min(share(budget.maxRequests), budget.maxRequests - reserve.requests),
    ),
    toolCalls: Math.min(share(budget.maxToolCalls), budget.maxToolCalls - reserve.toolCalls),
    tokens: Math.min(share(budget.maxTokens), budget.maxTokens - reserve.tokens),
    deadline:
      startedAt +
      Math.min(
        budget.wallSeconds * 1000 * INVESTIGATION_SHARE,
        budget.wallSeconds * 1000 - reserve.ms,
      ),
  }
}

/** Share of each hard limit investigation may reach once groups have returned. */
export const ADAPTIVE_SHARE = 0.85

/** Candidates still expected from groups not yet checked, from the rate measured so far.
 * Never below EXPECTED_CANDIDATES, so a quiet start cannot release the whole reserve. */
export const lateCandidates = (found: number, checked: number, remaining: number) =>
  Math.max(EXPECTED_CANDIDATES, Math.ceil((found * Math.max(0, remaining)) / Math.max(1, checked)))

/** Raise `current` toward ADAPTIVE_SHARE of `limit`, keeping `held` free. */
const release = (current: number, limit: number, held: number) =>
  Math.max(current, Math.min(Math.floor(limit * ADAPTIVE_SHARE), limit - held))

/** Once the first groups return, release unused verification headroom for more
 * investigation. Requests and tool calls are released like tokens and time: only
 * down to what verifying the known and the measured late candidates needs, and
 * never past ADAPTIVE_SHARE of a hard limit. No new spend is authorized here. */
export const adaptivePool = (
  pool: Ceiling,
  hard: Ceiling,
  budget: Budget,
  found: number,
  perCandidate: number,
  late: number = EXPECTED_CANDIDATES,
): Ceiling => {
  const reserve = verificationReserve(budget, found + late, perCandidate)
  return {
    requests: release(pool.requests, hard.requests, reserve.requests),
    toolCalls: release(pool.toolCalls, hard.toolCalls, reserve.toolCalls),
    tokens: release(pool.tokens, hard.tokens, reserve.tokens),
    deadline: Math.max(
      pool.deadline,
      hard.deadline - Math.max(reserve.ms, budget.wallSeconds * 1000 * 0.2),
    ),
  }
}

/** Remaining room under a ceiling. */
export const leftUnder = (c: Ceiling, u: Usage) => ({
  requests: c.requests - u.requests,
  toolCalls: c.toolCalls - u.toolCalls,
  tokens: c.tokens - u.tokens,
  ms: c.deadline - u.now,
})

/** Lower of two ceilings, field by field. */
export const lower = (a: Ceiling, b: Ceiling): Ceiling => ({
  requests: Math.min(a.requests, b.requests),
  toolCalls: Math.min(a.toolCalls, b.toolCalls),
  tokens: Math.min(a.tokens, b.tokens),
  deadline: Math.min(a.deadline, b.deadline),
})

/**
 * A fair share of what is left under `pool` for one of `remaining` items, so early items cannot
 * starve later ones. Requests get at least `minRequests` when the pool still has them.
 */
export const fairShare = (
  pool: Ceiling,
  u: Usage,
  remaining: number,
  minRequests: number,
): Ceiling => {
  const left = leftUnder(pool, u)
  const n = Math.max(1, remaining)
  return {
    requests:
      u.requests + Math.min(left.requests, Math.max(minRequests, Math.floor(left.requests / n))),
    toolCalls: u.toolCalls + Math.max(0, Math.floor(left.toolCalls / n)),
    tokens: u.tokens + Math.max(0, Math.floor(left.tokens / n)),
    deadline: u.now + Math.max(0, Math.floor(left.ms / n)),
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
 * A planned part's smallest useful run (one tool round and its answer) may cost at most this share
 * of the investigation tokens, so one part cannot exhaust the pool and later parts still start.
 */
export const PART_SHARES = 3
/** The single-conversation fast path may use at most half of the investigation tokens up front. */
export const WHOLE_SHARES = 2

/**
 * Tokens a group with this initial prompt needs left before it may start: the inverse of
 * `affordablePrompt`, and never less than two requests over the prompt. Mirrors the admission
 * check exactly, so a reserve made with it always admits the group.
 */
export const admissionTokens = (
  prompt: number,
  calibration: number,
  extra: { toolTokens: number; finalTokens: number; maxOutputTokens: number },
) => {
  const output =
    Math.min(extra.maxOutputTokens, ROUND_OUTPUT) + Math.min(extra.maxOutputTokens, FINAL_OUTPUT)
  const fixed = extra.toolTokens + INITIAL_GROWTH + extra.finalTokens
  return Math.max(
    Math.ceil(2 * calibration * prompt),
    Math.ceil(calibration * (2 * prompt + fixed)) + output + 128 + Math.ceil(2 * calibration),
  )
}

/** Field by field, the higher of two ceilings. */
export const higher = (a: Ceiling, b: Ceiling): Ceiling => ({
  requests: Math.max(a.requests, b.requests),
  toolCalls: Math.max(a.toolCalls, b.toolCalls),
  tokens: Math.max(a.tokens, b.tokens),
  deadline: Math.max(a.deadline, b.deadline),
})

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
