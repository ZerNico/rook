// Shared model conversations, tool rounds and bounded output recovery.
import type { ReviewStopCode } from '@rook/core'
import { Effect, Option, Ref, Schema } from 'effect'
import { AiError, Chat } from 'effect/ai'
import type { LanguageModel, Response } from 'effect/ai'
import { STOP_TEXT, sentence } from './assemble'
import {
  ContextOverflow,
  acceptReply,
  compactAll,
  ensureFit,
  estimatePrompt,
  estimateSchema,
  estimateText,
  estimateToolkit,
  growReply,
  isContextOverflow,
  isNamed,
  refuseReply,
  replyLimit,
} from './context'
import { looksCut } from './candidates'
import type { ContextBudget } from './context'
import { describeError, withReplyLimit } from './model'
import type { Investigated } from './recovery'
import { dispositionsOf } from './disposition'
import { mergeInvestigation } from './recovery'
import {
  FINISH_REVIEW,
  FIX_ANCHOR,
  INVESTIGATOR_SYSTEM,
  COMPACT_INVESTIGATOR,
  ASSESSMENT_RULE,
  PlainVerdict,
  Verdict,
  budgetSection,
  extensionNote,
  roundsNote,
} from './prompts'
import { canRequest, recordUsage } from './run'
import type { RunState } from './run'
import {
  FINAL_OUTPUT,
  INITIAL_GROWTH,
  ROUND_OUTPUT,
  leftUnder,
  roundStop,
  roundsLeft,
} from './schedule'
import type { Ceiling, RoundCosts } from './schedule'
import type { Reader } from './snapshot'
import type { FileDiff } from './diff'
import {
  ReviewTools,
  InvestigationTools,
  ReportingTools,
  Reports,
  makeToolScope,
  reviewToolsLayer,
} from './tools'
import type { ToolScope } from './tools'

export class ReviewFailure extends Error {
  override readonly name = 'ReviewFailure'
  constructor(
    message: string,
    /** Why the work stopped, when it was a limit or an invalid answer rather than a provider error. */
    readonly code?: ReviewStopCode,
    readonly malformedResponse = false,
    /** The reply ran into its length limit. */
    readonly cut = false,
  ) {
    super(message)
  }
}

export const flagOf = (error: unknown, key: 'malformedResponse' | 'cut') =>
  isNamed(error, 'ReviewFailure') && Object.getOwnPropertyDescriptor(error, key)?.value === true

export const badToolArguments = (error: unknown) =>
  AiError.isAiError(error) && error.reason._tag === 'ToolParameterValidationError'

const isStopCode = (value: unknown): value is ReviewStopCode =>
  typeof value === 'string' && Object.hasOwn(STOP_TEXT, value)

/** Stop code of a failed conversation. */
export const codeOf = (error: unknown): ReviewStopCode => {
  if (badToolArguments(error)) {
    return 'invalid-output'
  }
  if (isContextOverflow(error)) {
    return 'context'
  }
  if (isNamed(error, 'PartTimeout')) {
    return 'time'
  }
  if (isNamed(error, 'ReviewFailure')) {
    const code: unknown = Object.getOwnPropertyDescriptor(error, 'code')?.value
    return isStopCode(code) ? code : 'invalid-output'
  }
  return 'provider'
}

/** Shared, per-review state for every conversation: budgets, context limits and the snapshot. */
export interface Engine {
  readonly reader: Reader
  run: RunState
  ctx: ContextBudget
  apiKey: string | undefined
  /** Reported over estimated input tokens, at least 1, so projections follow the provider. */
  calibration: number
  /** Average request duration so far, for time projections. */
  requestMs: number
  timed: number
  /** Average estimated history growth per tool round. */
  growth: number
}

export const makeEngine = (
  reader: Reader,
  run: RunState,
  ctx: ContextBudget,
  apiKey: string | undefined,
): Engine => ({
  reader,
  run,
  ctx,
  apiKey,
  calibration: 1,
  requestMs: 0,
  timed: 0,
  growth: INITIAL_GROWTH,
})

export const TOOL_TOKENS = estimateToolkit(ReviewTools)
export const INVESTIGATION_TOKENS = estimateToolkit(InvestigationTools)
export const FINISH_TOKENS = estimateToolkit(ReportingTools) + estimateText(FINISH_REVIEW)
export const VERDICT_TOKENS = estimateSchema(Verdict)

export const usageNow = (run: RunState) => ({
  requests: run.requests,
  toolCalls: run.toolCalls,
  tokens: run.tokensSeen,
  now: Date.now(),
})

/** Code for a request the hard budget no longer allows. */
export const hardStop = (run: RunState): ReviewStopCode | undefined =>
  canRequest(run) ? undefined : run.requests >= run.budget.maxRequests ? 'requests' : 'tokens'

/** Learn request duration and the provider's token count relative to the estimate. */
const observe = (
  e: Engine,
  startedMs: number,
  estimatedInput: number,
  usage: Response.Usage | undefined,
) => {
  e.requestMs = (e.requestMs * e.timed + (Date.now() - startedMs)) / (e.timed + 1)
  e.timed++
  const input = usage?.inputTokens.total
  if (input !== undefined && estimatedInput > 0) {
    e.calibration = Math.max(1, Math.min(4, (e.calibration + input / estimatedInput) / 2))
  }
}

/** The provider answered, even though Rook could not use what the model wrote. */
const modelAnswered = (error: unknown) =>
  AiError.isAiError(error) &&
  (error.reason._tag === 'StructuredOutputError' ||
    error.reason._tag === 'ToolParameterValidationError')

/** One gate for every request, including format, context and reply retries.
 * Charge missing usage on interruption too. The provider may still report
 * more input than estimated, which immediately reduces what can run next. */
const attemptRequest = <A extends { usage: Response.Usage }, E, R>(
  e: Engine,
  estimatedInput: number,
  ceiling: Ceiling,
  request: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    for (;;) {
      const started = Date.now()
      const left = leftUnder(ceiling, usageNow(e.run))
      const input = Math.ceil(e.calibration * estimatedInput)
      const maximum = replyLimit(e.ctx, input)
      const limit = Math.min(maximum, left.tokens - input)
      const stop =
        left.requests < 1 ? 'requests' : left.ms <= 0 ? 'time' : limit < 1 ? 'tokens' : undefined
      if (stop) {
        return yield* Effect.fail(
          new ReviewFailure(sentence(`${STOP_TEXT[stop]} before the model answered`), stop),
        )
      }
      const charge = (usage?: Response.Usage) => recordUsage(e.run, usage, input, limit)
      const result = yield* Effect.result(
        request.pipe(
          withReplyLimit(limit),
          Effect.onInterrupt(() => Effect.sync(() => charge())),
        ),
      )
      charge(result._tag === 'Success' ? result.success.usage : undefined)
      if (result._tag === 'Success') {
        observe(e, started, estimatedInput, result.success.usage)
      }
      if (result._tag === 'Success' || modelAnswered(result.failure)) {
        acceptReply(e.ctx, limit)
      } else if (refuseReply(e.ctx, limit) && canRequest(e.run)) {
        continue
      }
      return { result, budgetCapped: limit < maximum }
    }
  })

/**
 * After a reply to a request of `estimatedInput` tokens was cut: raise its reply limit when that
 * may still grow, and say so. Returns whether asking again gets a larger limit.
 */
const growReplyLimit = (e: Engine, phase: Talk['phase'], estimatedInput: number) => {
  const input = e.calibration * estimatedInput
  if (!growReply(e.ctx, input)) {
    return false
  }
  e.run.progress({
    phase,
    message: `A model reply was cut at its length limit, so the next one may use up to ${replyLimit(e.ctx, input)} tokens`,
  })
  return true
}

/** Projected cost of one more tool round on this history and of the answer after it. */
export const costsOf = (
  e: Engine,
  historyTokens: number,
  finalTokens: number,
  toolTokens = TOOL_TOKENS,
): RoundCosts => {
  const output = e.ctx.limits.maxOutputTokens
  const round =
    Math.ceil(e.calibration * (historyTokens + toolTokens)) + Math.min(output, ROUND_OUTPUT)
  const final =
    Math.ceil(e.calibration * Math.min(e.ctx.inputLimit, historyTokens + e.growth + finalTokens)) +
    Math.min(output, FINAL_OUTPUT)
  return { round, final, requestMs: e.requestMs }
}

/** One conversation's limits: a ceiling under the hard budget, turns and its own tool scope. */
interface Talk {
  ceiling: Ceiling
  maxTurns: number
  scope: ToolScope
  phase: 'investigating' | 'verifying'
  /** Estimated input tokens the answer request adds (schema and prompt). */
  finalTokens: number
  recovery?: boolean
  /** Only a whole first pass can spend spare capacity on a final anchor correction. */
  repairLimit?: (checks: number) => Ceiling
  /** A later failed extension cannot erase an earlier valid assessment. */
  partial?: Investigated
  reports: Reports
}

export const makeTalk = (
  ceiling: Ceiling,
  maxTurns: number,
  phase: Talk['phase'],
  finalTokens: number,
  files?: ReadonlyArray<FileDiff>,
): Talk => ({
  ceiling,
  maxTurns,
  scope: makeToolScope(ceiling.toolCalls),
  reports: new Reports(files),
  phase,
  finalTokens,
})

/** Tool rounds this conversation can plan for, as told to the model up front. */
const plannedRounds = (e: Engine, talk: Talk, promptTokens: number) =>
  roundsLeft(
    talk.ceiling,
    usageNow(e.run),
    costsOf(e, promptTokens, talk.finalTokens, INVESTIGATION_TOKENS),
    e.growth,
    talk.maxTurns,
  )

/** Where a run of tool rounds ended. */
interface Rounds {
  stopped: ReviewStopCode | undefined
  /** The model's reply when it answered on its own. */
  text: string | undefined
  /** Tool rounds this conversation has run in total. */
  turns: number
  /** Calls with new, readable results in the last tool round. */
  lastFresh: number
}

interface RoundOptions {
  reporting?: boolean
  /** Assess after this many tool rounds in total, instead of running to the turn limit. */
  limit?: number
  /** Tool rounds the conversation already ran. */
  from?: number
  /** Trusted note sent with the first request. */
  note?: string
  /** These rounds go past the plan: stop as soon as one finds nothing new. */
  extended?: boolean
}

/**
 * Run tool-assisted turns until the model answers without tools, the planned limit is reached or
 * one more round would leave no room for the answer. Each call, including the answer, must fit the same job.
 * Before each request the history must fit the window (compacting older tool output first). A
 * provider context-length error compacts all tool output and retries once; otherwise it is a
 * ContextOverflow. Returns the model's text when it answered on its own.
 */
export const investigate = (e: Engine, chat: Chat.Chat, talk: Talk, options: RoundOptions = {}) =>
  Effect.gen(function* () {
    const { run, ctx } = e
    const layer = reviewToolsLayer(e.reader, run, talk.phase, talk.scope)
    const reporting = options.reporting
    const tools = reporting ? INVESTIGATION_TOKENS : TOOL_TOKENS
    const from = options.from ?? 0
    const limit = options.limit ?? talk.maxTurns
    let stalled = 0
    let lastInput = 0
    let retried = false
    let noted = Number.POSITIVE_INFINITY
    let lastFresh = 0
    let note = options.note
    const end = (turn: number, stopped: ReviewStopCode | undefined, text?: string): Rounds => ({
      stopped,
      text,
      turns: turn,
      lastFresh,
    })
    for (let turn = from; ; turn++) {
      if (options.limit !== undefined && turn >= limit) {
        return end(turn, undefined)
      }
      const history = yield* Ref.get(chat.history)
      const costs = costsOf(e, estimatePrompt(history), talk.finalTokens, tools)
      // A gateway can charge more than the estimated input. Another round
      // resends this history twice, so use the last actual input as a floor.
      costs.round = Math.max(lastInput, costs.round)
      costs.final = Math.max(lastInput, costs.final)
      const hard = hardStop(run)
      if (hard) {
        return end(turn, hard)
      }
      const stop = roundStop(talk.ceiling, usageNow(run), costs, turn, talk.maxTurns)
      if (stop) {
        return end(turn, stop)
      }
      if (!(yield* ensureFit(ctx, chat, tools))) {
        if (turn === from && from === 0) {
          return yield* Effect.fail(
            new ContextOverflow('The prompt does not fit the context window'),
          )
        }
        return end(turn, 'context')
      }
      const fitted = yield* Ref.get(chat.history)
      if (fitted !== history) {
        // Older results were compacted; a repeated call must be answered again.
        talk.scope.seen.clear()
      }
      // Count down to the same limit the model was told about.
      const left = roundsLeft(talk.ceiling, usageNow(run), costs, e.growth, limit - turn)
      const notes: Array<string> = note ? [note] : []
      if (turn > from && left <= 2 && left < noted) {
        notes.push(roundsNote(left))
        noted = left
      }
      const before = estimatePrompt(fitted)
      const refused = talk.scope.refused
      const fresh = talk.scope.fresh
      const prompt = notes.length ? notes.join('\n\n') : []
      const recorded = talk.reports.recorded
      talk.reports.misplaced.clear()
      // Some reasoning models reject forced tool choice. Require a valid
      // finish locally, regardless of what the endpoint accepts.
      const request = reporting
        ? chat
            .generateText({ prompt, toolkit: InvestigationTools })
            .pipe(Effect.provide(talk.reports.layer), Effect.provide(layer))
        : chat.generateText({ prompt, toolkit: ReviewTools }).pipe(Effect.provide(layer))
      const { result, budgetCapped } = yield* attemptRequest(
        e,
        before + tools + estimateText(notes.join('\n\n')),
        // Enforce the reserve used by roundStop at dispatch too. Missing usage
        // is charged at the full offered output limit, even for one small read.
        { ...talk.ceiling, tokens: talk.ceiling.tokens - costs.final },
        request,
      )
      if (result._tag === 'Failure') {
        if (!isContextOverflow(result.failure)) {
          return yield* Effect.fail(result.failure)
        }
        if (!retried && ctx.retries < ctx.maxRetries && (yield* compactAll(chat))) {
          retried = true
          ctx.retries++
          talk.scope.seen.clear()
          turn--
          continue
        }
        return yield* Effect.fail(
          new ContextOverflow(
            `Provider rejected the request as too long: ${describeError(result.failure, e.apiKey)}`,
          ),
        )
      }
      if (result.success.finishReason === 'length') {
        talk.reports.finishes.length = 0
        // The reply ran into its limit, often because the model spent it on reasoning. With room
        // to grow the limit, take the cut reply back out of the history and ask again.
        if (!budgetCapped && growReplyLimit(e, talk.phase, before + tools)) {
          yield* Ref.set(chat.history, fitted)
          talk.scope.seen.clear()
          turn--
          continue
        }
        return end(turn, 'output')
      }
      note = undefined
      if (reporting && talk.reports.finishes.length) {
        // A finish cannot attest to a read whose result hasn't reached the model yet.
        if (
          result.success.toolCalls.every(
            (c) => c.name === 'reportFinding' || c.name === 'finishReview',
          )
        ) {
          return end(turn, undefined)
        }
        talk.reports.finishes.length = 0
      }
      if (result.success.toolCalls.length === 0) {
        return end(turn, undefined, result.success.text)
      }
      lastInput = result.success.usage.inputTokens.total ?? 0
      lastFresh = talk.scope.fresh - fresh
      const grown = estimatePrompt(yield* Ref.get(chat.history)) - before
      e.growth = Math.max(INITIAL_GROWTH / 4, (e.growth + grown) / 2)
      if (talk.scope.refused > refused) {
        // The model asked for more than its tool budget; it has been told to answer.
        return end(turn + 1, 'tools')
      }
      // Allow one correction after a bad read. During an extension the
      // previous assessment is already available, so stop on the first stall.
      stalled = lastFresh || talk.reports.recorded > recorded ? 0 : stalled + 1
      if (stalled >= (options.extended ? 1 : 2)) {
        return end(turn + 1, 'no-progress')
      }
    }
  })

/** Keep at least three quarters of the room after tools for the diff and reads. */
const FULL_SYSTEM_TOKENS = estimateText(INVESTIGATOR_SYSTEM + '\n' + ASSESSMENT_RULE)
export const investigatorSystem = (ctx: ContextBudget) =>
  ctx.inputLimit - INVESTIGATION_TOKENS < 4 * FULL_SYSTEM_TOKENS || ctx.retries >= 2
    ? COMPACT_INVESTIGATOR
    : INVESTIGATOR_SYSTEM
const decodeFullVerdict = Schema.decodeUnknownOption(Verdict)
const decodePlainVerdict = Schema.decodeUnknownOption(PlainVerdict)
/** A malformed optional edit never costs a verdict: the rest still decodes without it. */
export const decodeVerdict = (input: unknown): Option.Option<Verdict> =>
  Option.orElse(decodeFullVerdict(input), () => decodePlainVerdict(input))

/**
 * A final answer given directly as JSON text, when it is a single object that passes the schema.
 * Anything else (a note, prose, a partial object) yields undefined and the answer is requested.
 */
export const directAnswer = <A>(
  decode: (input: unknown) => Option.Option<A>,
  text: string | undefined,
): A | undefined => {
  const t = (text ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
  if (!t.startsWith('{') || !t.endsWith('}')) {
    return undefined
  }
  try {
    return Option.getOrUndefined(decode(JSON.parse(t)))
  } catch {
    return undefined
  }
}

/**
 * Ask for a schema-validated object, with one repair attempt on malformed output. The first
 * attempt and all retries have the same limits. A provider length error
 * gets one compacted retry.
 */
export const structured = <A>(
  e: Engine,
  chat: Chat.Chat,
  schemaTokens: number,
  prompt: string,
  objectName: string,
  ceiling: Ceiling,
  request: (
    prompt: string,
  ) => Effect.Effect<
    { value: A; usage: Response.Usage },
    AiError.AiError,
    LanguageModel.LanguageModel
  >,
  recovery = false,
): Effect.Effect<A, ReviewFailure | ContextOverflow, LanguageModel.LanguageModel> =>
  Effect.gen(function* () {
    const { run, ctx } = e
    let lastError: unknown
    let retried = false
    let stop: ReviewStopCode | undefined
    let cut = false
    // A single-attempt answer gets a second one only after its reply limit grew.
    let attempts = recovery ? 1 : 2
    for (let attempt = 0; attempt < attempts; attempt++) {
      stop = hardStop(run)
      if (stop) {
        break
      }
      const text =
        attempt === 0
          ? prompt
          : `Your previous answer was not valid for the schema. It may have been cut off by the reply length limit. ${prompt} Return only valid, compact JSON. Escape quotes and newlines in strings. No fences or prose.`
      const extra = schemaTokens + estimateText(text)
      if (!(yield* ensureFit(ctx, chat, extra))) {
        return yield* Effect.fail(
          new ContextOverflow(`The ${objectName} request does not fit the context window`),
        )
      }
      const input = estimatePrompt(yield* Ref.get(chat.history)) + extra
      const { result, budgetCapped } = yield* attemptRequest(e, input, ceiling, request(text))
      if (result._tag === 'Success') {
        return result.success.value
      }
      if (isContextOverflow(result.failure)) {
        if (!retried && ctx.retries < ctx.maxRetries && (yield* compactAll(chat))) {
          retried = true
          ctx.retries++
          attempt--
          continue
        }
        return yield* Effect.fail(
          new ContextOverflow(`Provider rejected the ${objectName} request as too long`),
        )
      }
      lastError = result.failure
      // Only a model-format error can be repaired by asking for JSON again.
      // Do not replay auth, transport or other provider failures as bad output.
      if (!AiError.isAiError(lastError) || lastError.reason._tag !== 'StructuredOutputError') {
        return yield* Effect.fail(new ReviewFailure(describeError(lastError, e.apiKey), 'provider'))
      }
      const answered = lastError.reason.responseText
      cut = looksCut(answered)
      // An empty or unfinished answer ran into the reply limit. Give the next attempt more room
      // when the limit may still grow.
      if (
        cut &&
        !budgetCapped &&
        growReplyLimit(e, run.stage === 'verification' ? 'verifying' : 'investigating', input) &&
        attempts === 1
      ) {
        attempts = 2
      }
    }
    if (lastError !== undefined) {
      return yield* Effect.fail(
        new ReviewFailure(
          `The model did not return a valid ${objectName}: ${describeError(lastError, e.apiKey)}`,
          'invalid-output',
          true,
          cut,
        ),
      )
    }
    return yield* Effect.fail(
      new ReviewFailure(
        sentence(`${STOP_TEXT[stop ?? 'requests']} before the model answered`),
        stop ?? 'requests',
      ),
    )
  })

/**
 * Whether a conversation got nowhere because its replies ran into the length limit: a tool round
 * or the answer was cut and no entry was checked. Such a group is worth reviewing in smaller ones.
 */
export const cutShort = (o: Investigated) =>
  (o.stopped === 'output' || o.cause === 'output') && (o.checked?.size ?? 0) === 0

/** Last turn offers only the two reporting messages. A model that can only
 * send one tool call per reply may need another turn to finish. A successful
 * finish never needs an acknowledgement request. */
const finish = (e: Engine, chat: Chat.Chat, talk: Talk) =>
  Effect.gen(function* () {
    const reports = talk.reports
    let retries = talk.recovery ? 0 : 1
    while (!reports.finishes.length) {
      const history = yield* Ref.get(chat.history)
      if (!(yield* ensureFit(e.ctx, chat, FINISH_TOKENS))) {
        return yield* Effect.fail(
          new ContextOverflow('The reporting tools do not fit the context window'),
        )
      }
      let before = yield* Ref.get(chat.history)
      let input = estimatePrompt(before) + FINISH_TOKENS
      if (
        Math.ceil(e.calibration * input) >= talk.ceiling.tokens - e.run.tokensSeen &&
        (yield* compactAll(chat))
      ) {
        before = yield* Ref.get(chat.history)
        input = estimatePrompt(before) + FINISH_TOKENS
      }
      // An open assessment can resume reads after this reporting turn.
      if (before !== history) {
        talk.scope.seen.clear()
      }
      const n = reports.recorded
      reports.misplaced.clear()
      const { result, budgetCapped } = yield* attemptRequest(
        e,
        input,
        talk.ceiling,
        chat
          .generateText({ prompt: FINISH_REVIEW, toolkit: ReportingTools })
          .pipe(Effect.provide(reports.layer)),
      )
      if (result._tag === 'Failure') {
        if (
          isContextOverflow(result.failure) &&
          retries > 0 &&
          e.ctx.retries < e.ctx.maxRetries &&
          (yield* compactAll(chat))
        ) {
          e.ctx.retries++
          talk.scope.seen.clear()
          retries--
          continue
        }
        return yield* Effect.fail(result.failure)
      }
      const cut = result.success.finishReason === 'length'
      if (!cut && (reports.finishes.length || reports.recorded > n)) {
        continue
      }
      if (cut) {
        reports.finishes.length = 0
        yield* Ref.set(chat.history, before)
      }
      if (retries-- <= 0 || (cut && (budgetCapped || !growReplyLimit(e, talk.phase, input)))) {
        return yield* Effect.fail(
          new ReviewFailure(
            cut ? STOP_TEXT.output : 'The model did not call finishReview',
            cut ? 'output' : 'invalid-output',
            true,
            cut,
          ),
        )
      }
    }
    const finishes = reports.finishes.splice(0)
    if (finishes.length !== 1) {
      return yield* Effect.fail(
        new ReviewFailure('Expected one finishReview call', 'invalid-output', true),
      )
    }
    return finishes[0]
  })

/** One optional reporting-only turn for a context line submitted alongside
 * finishReview. Never restart a review or spend the reserve for verification. */
const correctAnchors = (e: Engine, chat: Chat.Chat, talk: Talk) =>
  Effect.gen(function* () {
    const { reports, ceiling } = talk
    const fixes = [...reports.misplaced.keys()].filter(
      (index) => !reports.candidates.some((c) => reports.matchesCorrection(index, c)),
    )
    const checks = reports.recorded + fixes.length
    const reserve = talk.repairLimit?.(checks)
    if (!reserve || !fixes.length || checks > e.run.budget.maxVerifications) {
      return
    }
    const used = usageNow(e.run)
    const left = leftUnder(ceiling, used)
    const spare = leftUnder(reserve, used)
    const input =
      estimatePrompt(yield* Ref.get(chat.history)) +
      estimateToolkit(ReportingTools) +
      estimateText(FIX_ANCHOR)
    const estimated = Math.ceil(e.calibration * input)
    if (
      Math.min(left.requests, spare.requests) < 1 ||
      Math.min(left.ms, spare.ms) <= e.requestMs ||
      estimated > e.ctx.inputLimit ||
      estimated + FINAL_OUTPUT > Math.min(32_000, left.tokens, spare.tokens)
    ) {
      return
    }
    e.run.progress({
      phase: talk.phase,
      message: 'Checking which changed line introduced a reported issue',
    })
    const corrections = new Reports(reports.files)
    const { result } = yield* attemptRequest(
      e,
      input,
      {
        ...ceiling,
        requests: used.requests + 1,
        tokens: used.tokens + estimated + FINAL_OUTPUT,
      },
      chat
        .generateText({ prompt: FIX_ANCHOR, toolkit: ReportingTools })
        .pipe(Effect.provide(corrections.layer)),
    ).pipe(byDeadline(reserve.deadline, 'No time left to correct the finding location'))
    if (result._tag === 'Success' && result.success.finishReason !== 'length') {
      // Never pick between competing lines or change any other field.
      for (const index of fixes) {
        const valid = corrections.candidates.filter((c) => reports.matchesCorrection(index, c))
        if (valid.length === 1) {
          reports.candidates[index] = { ...reports.candidates[index], line: valid[0].line }
        }
      }
    }
  })

const readGroup = (e: Engine, prompt: string, talk: Talk, entries: number, batchLimit: number) =>
  Effect.gen(function* () {
    const task =
      entries === 0
        ? 'This is a cross-part check, not a file assessment. Use files: [] in finishReview. Part numbers are not file IDs.'
        : ASSESSMENT_RULE
    const system = investigatorSystem(e.ctx) + '\n' + task
    const rounds = Math.min(
      batchLimit,
      plannedRounds(e, talk, estimateText(system) + estimateText(prompt)),
    )
    const chat = yield* Chat.fromPrompt([
      { role: 'system', content: system },
      {
        role: 'user',
        content: `${prompt}\n\n${budgetSection(rounds, Math.max(0, talk.ceiling.toolCalls - e.run.toolCalls))}`,
      },
    ])
    let answer = yield* investigate(e, chat, talk, { reporting: true, limit: batchLimit })
    for (;;) {
      const report = yield* finish(e, chat, talk)
      const d = dispositionsOf(report.files, entries)
      if (!d && talk.partial) {
        // The last valid assessment still owns the open and blocked entries.
        // Its candidate list is shared with this turn, even on a bad finish.
        return { ...talk.partial, cause: 'invalid-output' } satisfies Investigated
      }
      const final = mergeInvestigation(talk.partial?.final, {
        summary: report.summary,
        notes: report.notes,
        walkthrough: report.walkthrough,
        candidates: talk.reports.candidates,
      })
      if (!d) {
        return {
          final,
          stopped: 'invalid-output',
          checked: new Set<number>(),
        } satisfies Investigated
      }
      // Each valid finish replaces the entire assessment. A later read can
      // reveal a missing dependency for an entry previously marked checked.
      const { checked, needs, blocked } = d
      if (checked.size === entries) {
        const complete: Investigated = { final, stopped: undefined }
        if (talk.repairLimit && talk.reports.misplaced.size) {
          talk.partial = complete
          yield* correctAnchors(e, chat, talk)
        }
        return complete
      }
      const open = (cause: ReviewStopCode): Investigated => ({
        final,
        stopped: 'needs-context',
        checked,
        cause,
        needs,
        blocked,
        reads: [...talk.scope.reads],
      })
      if (needs.size === 0) {
        return open('context-unavailable')
      }
      if (answer.stopped) {
        return open(answer.stopped)
      }
      if (!answer.lastFresh) {
        return open('no-progress')
      }
      const history = yield* Ref.get(chat.history)
      const costs = costsOf(e, estimatePrompt(history), FINISH_TOKENS, INVESTIGATION_TOKENS)
      const stop = roundStop(talk.ceiling, usageNow(e.run), costs, answer.turns, talk.maxTurns)
      if (stop) {
        return open(stop)
      }
      const more = Math.max(
        1,
        Math.min(
          Math.max(2, batchLimit),
          roundsLeft(talk.ceiling, usageNow(e.run), costs, e.growth, talk.maxTurns - answer.turns),
        ),
      )
      talk.partial = open('rounds')
      answer = yield* investigate(e, chat, talk, {
        reporting: true,
        from: answer.turns,
        limit: answer.turns + more,
        note: extensionNote(more),
        extended: true,
      })
    }
  })

class PartTimeout extends Error {
  override readonly name = 'PartTimeout'
}

export const byDeadline = (deadline: number, message: string) =>
  Effect.timeoutOrElse({
    duration: Math.max(1, deadline - Date.now()),
    orElse: () => Effect.fail(new PartTimeout(message)),
  })

/** Apply the deadline to the entire conversation, not just individual calls.
 * Keep earlier dispositions even if a later request fails or times out. */
export const investigation = (
  e: Engine,
  prompt: string,
  talk: Talk,
  entries = 0,
  batchLimit = talk.maxTurns,
) =>
  readGroup(e, prompt, talk, entries, batchLimit).pipe(
    byDeadline(talk.ceiling.deadline, 'The review ran past its time limit'),
    Effect.catch((error) => {
      const partial = talk.partial
      if (!partial) {
        return Effect.fail(error)
      }
      // A complete assessment only failed in optional work, such as an anchor
      // correction. It has no open entries, so it carries no stop cause.
      return Effect.succeed(partial.stopped ? { ...partial, cause: codeOf(error) } : partial)
    }),
  )
