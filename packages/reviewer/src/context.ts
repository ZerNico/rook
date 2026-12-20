// Per-request context budgeting. Estimates are conservative byte-based approximations (no
// tokenizer is available for arbitrary OpenAI-compatible routes), checked before every request,
// and paired with recovery from the provider's own context-length errors.
import { Effect, Ref } from 'effect'
import { Prompt, Tool } from 'effect/ai'
import type { Chat, Toolkit } from 'effect/ai'
import type { Schema } from 'effect'

/** Bytes per token for the estimator: below typical code and prose ratios, so it overestimates. */
export const BYTES_PER_TOKEN = 3
const MESSAGE_OVERHEAD = 8
/** Share of the window an initial prompt may use; the rest is room for tool history. */
export const INITIAL_SHARE = 0.55

export const estimateText = (text: string) =>
  Math.ceil(Buffer.byteLength(text, 'utf8') / BYTES_PER_TOKEN)

export const tokensToBytes = (tokens: number) => Math.max(0, Math.floor(tokens * BYTES_PER_TOKEN))

const asText = (value: unknown) =>
  typeof value === 'string' ? value : (JSON.stringify(value) ?? '')

/** Estimated input tokens of a prompt as it would be serialized for Chat Completions. */
export const estimatePrompt = (prompt: Prompt.Prompt) => {
  let tokens = 0
  for (const message of prompt.content) {
    tokens += MESSAGE_OVERHEAD
    if (typeof message.content === 'string') {
      tokens += estimateText(message.content)
      continue
    }
    for (const part of message.content) {
      switch (part.type) {
        case 'text':
        case 'reasoning':
          tokens += estimateText(part.text)
          break
        case 'tool-call':
          tokens += MESSAGE_OVERHEAD + estimateText(part.name + asText(part.params))
          break
        case 'tool-result':
          tokens += MESSAGE_OVERHEAD + estimateText(asText(part.result))
          break
        default:
          tokens += estimateText(asText(part))
      }
    }
  }
  return tokens
}

export const estimateToolkit = (toolkit: Toolkit.Any) => {
  let tokens = 0
  for (const tool of Object.values(toolkit.tools)) {
    tokens +=
      MESSAGE_OVERHEAD +
      estimateText(
        tool.name + (Tool.getDescription(tool) ?? '') + JSON.stringify(Tool.getJsonSchema(tool)),
      )
  }
  return tokens
}

export const estimateSchema = (schema: Schema.Top) =>
  MESSAGE_OVERHEAD + estimateText(JSON.stringify(Tool.getJsonSchemaFromSchema(schema)))

export interface Limits {
  contextWindowTokens: number
  maxInputTokens: number
  maxOutputTokens: number
}

/** How far a reply limit may go past the reserve. See `replyCeilingFor` in @rook/core. */
export interface ReplyCeiling {
  /** The most the reserve may grow to. */
  reserve: number
  /** The most one request with room in the window may ask for. */
  request: number
  /** Nobody stated the provider's maximum, so a larger limit is a try it may refuse. */
  probe: boolean
}

/** Reply limits past the reserve for one review. */
export interface ReplyRoom {
  /** The most the reserve may grow to after a cut reply. */
  reserve: number
  /** The most one request may ask for. */
  request: number
  /** The largest limit the provider has answered. A request above it is a try. */
  proven: number
  /** Requests may ask for more than the reserve when the window has room. */
  open: boolean
  /** The limits the review started with, to return to when the provider refuses a larger reply. */
  base: Limits
}

export interface ContextBudget {
  limits: Limits
  /** Estimated input tokens one request may use, after the output reserve and safety margin. */
  inputLimit: number
  /** Target for an initial prompt (system, user content and tools), leaving room to investigate. */
  initialTarget: number
  safety: number
  /** Context-overflow recoveries across the whole review (compaction retries and splits). */
  retries: number
  maxRetries: number
  reply: ReplyRoom
}

const inputLimitOf = (limits: Limits, safety: number) =>
  Math.max(
    0,
    Math.min(limits.maxInputTokens, limits.contextWindowTokens - limits.maxOutputTokens) - safety,
  )

export const makeContextBudget = (limits: Limits, reply?: ReplyCeiling): ContextBudget => {
  // A gateway may enforce a much smaller request cap than the underlying model.
  const usableWindow = Math.min(
    limits.contextWindowTokens,
    limits.maxInputTokens + limits.maxOutputTokens,
  )
  // An independent gateway input cap must not be eaten by the safety
  // margin of a much larger output allowance.
  const safety = Math.max(512, Math.ceil(Math.min(usableWindow, limits.maxInputTokens * 2) * 0.05))
  const inputLimit = inputLimitOf(limits, safety)
  const output = limits.maxOutputTokens
  const request = Math.max(output, reply?.request ?? 0)
  // Without a stated maximum only the starting limit is known to work.
  const probe = reply?.probe ?? false
  return {
    limits: { ...limits },
    inputLimit,
    initialTarget: Math.min(inputLimit, Math.floor(usableWindow * INITIAL_SHARE)),
    safety,
    retries: 0,
    maxRetries: 12,
    reply: {
      reserve: Math.max(output, reply?.reserve ?? 0),
      request,
      proven: probe ? output : request,
      open: !probe && request > output,
      base: { ...limits },
    },
  }
}

/**
 * The reply limit to send with one request of `inputTokens` estimated input: the reserve, or
 * what the window leaves beside the request when that is more and replies may use it. Estimates
 * can be low, so a second safety margin stays free.
 */
export const replyLimit = (ctx: ContextBudget, inputTokens: number) => {
  const reserve = ctx.limits.maxOutputTokens
  if (!ctx.reply.open) {
    return reserve
  }
  const room = ctx.limits.contextWindowTokens - 2 * ctx.safety - Math.ceil(inputTokens)
  return Math.max(reserve, Math.min(ctx.reply.request, room))
}

/**
 * After a reply to a request of `inputTokens` estimated input was cut at its limit: let replies
 * use the free room in the window, and when that gives this request no more, double the reserve
 * up to its ceiling. A larger reserve lowers the input limit by the same amount, so the next
 * request compacts older tool output sooner. An initial prompt always still fits: it takes at
 * most INITIAL_SHARE of the window and the reserve never more than a quarter. Returns whether
 * the same request would now get a larger limit. Figures the planner took earlier do not change.
 */
export const growReply = (ctx: ContextBudget, inputTokens: number) => {
  const before = replyLimit(ctx, inputTokens)
  ctx.reply.open = ctx.reply.request > ctx.limits.maxOutputTokens
  if (replyLimit(ctx, inputTokens) > before) {
    return true
  }
  const next = Math.min(ctx.reply.reserve, ctx.limits.maxOutputTokens * 2)
  if (next <= before) {
    return false
  }
  const limits = {
    ...ctx.limits,
    maxOutputTokens: next,
    maxInputTokens: Math.min(ctx.limits.maxInputTokens, ctx.limits.contextWindowTokens - next),
  }
  ctx.limits = limits
  ctx.inputLimit = inputLimitOf(limits, ctx.safety)
  ctx.initialTarget = Math.min(ctx.initialTarget, ctx.inputLimit)
  return true
}

/** The provider answered a request sent with this reply limit. */
export const acceptReply = (ctx: ContextBudget, limit: number) => {
  ctx.reply.proven = Math.max(ctx.reply.proven, limit)
}

/**
 * The provider failed a request whose reply limit was above anything it had answered. Never ask
 * for more than the proven limit again in this review, and take back a reserve that grew past it.
 * Returns whether anything changed, so the request is worth sending again.
 */
export const refuseReply = (ctx: ContextBudget, limit: number) => {
  const { proven, base } = ctx.reply
  if (limit <= proven) {
    return false
  }
  ctx.reply.request = proven
  ctx.reply.reserve = Math.min(ctx.reply.reserve, proven)
  ctx.reply.open = proven > base.maxOutputTokens
  if (ctx.limits.maxOutputTokens > proven) {
    ctx.limits = { ...base }
    ctx.inputLimit = inputLimitOf(base, ctx.safety)
  }
  return true
}

/** The request would not fit the model's context window, by estimate or by provider response. */
export class ContextOverflow extends Error {
  override readonly name = 'ContextOverflow'
}

/** Recognize Rook's own errors by name; they never cross a serialization boundary. */
export const isNamed = (error: unknown, name: string) =>
  error instanceof Error && error.name === name

const OVERFLOW_TEXT =
  /context[ _-]?(length|window)|maximum context|context_length_exceeded|too many tokens|prompt is too long|input is too long|(input|prompt|request).{0,40}(too long|too large|exceeds)|exceeds? .{0,40}(token|context)|reduce the length/i

/** Own data properties of an error-like value, by kind, without assuming its shape. */
const field = (value: object, key: string) => {
  const v: unknown = Object.getOwnPropertyDescriptor(value, key)?.value
  return {
    text: typeof v === 'string' ? v : undefined,
    number: typeof v === 'number' ? v : undefined,
    object: typeof v === 'object' && v !== null ? v : undefined,
  }
}

const textsOf = (error: object | undefined, depth = 0): Array<string> => {
  if (error === undefined || depth > 3) {
    return []
  }
  const out: Array<string> = error instanceof Error ? [error.message] : []
  for (const key of ['message', 'description', 'errorCode', 'code', 'body']) {
    const text = field(error, key).text
    if (text !== undefined) {
      out.push(text)
    }
  }
  for (const key of ['reason', 'cause', 'metadata', 'http', 'openai-compat', 'error']) {
    out.push(...textsOf(field(error, key).object, depth + 1))
  }
  return out
}

const statusOf = (error: object | undefined, depth = 0): number | undefined => {
  if (error === undefined || depth > 4) {
    return undefined
  }
  const status = field(error, 'status').number
  if (status !== undefined) {
    return status
  }
  for (const key of ['reason', 'http', 'response']) {
    const found = statusOf(field(error, key).object, depth + 1)
    if (found !== undefined) {
      return found
    }
  }
  return undefined
}

/**
 * Whether a provider error says the request exceeded the context window. Only client errors
 * (400/413/422 or none reported) with length wording count, so outages are never retried as splits.
 */
export const isContextOverflow = (error: unknown) => {
  if (isNamed(error, 'ContextOverflow')) {
    return true
  }
  if (typeof error !== 'object' || error === null) {
    return typeof error === 'string' && OVERFLOW_TEXT.test(error)
  }
  const status = statusOf(error)
  if (status !== undefined && status !== 400 && status !== 413 && status !== 422) {
    return false
  }
  return textsOf(error).some((t) => OVERFLOW_TEXT.test(t))
}

export const OMITTED = '[output omitted to fit the context window; call the tool again if needed]'

const compactResult = (part: Prompt.ToolResultPart) => {
  const text = asText(part.result)
  // Preserve short results and report feedback. Size also makes the operation
  // idempotent without treating an omission marker in source as trusted state.
  const head = text.split('\n', 1)[0]?.slice(0, 200) ?? ''
  const result = head ? `${head}\n${OMITTED}` : OMITTED
  if (Buffer.byteLength(result) >= Buffer.byteLength(text)) {
    return part
  }
  return Prompt.toolResultPart({
    id: part.id,
    name: part.name,
    isFailure: part.isFailure,
    providerExecuted: part.providerExecuted,
    result,
    options: part.options,
  })
}

/**
 * Replace older tool outputs with short references, oldest first. Every tool call keeps its result
 * part (with the same id), so call/result pairing stays valid for the provider.
 * `keepRecent` is the number of most recent tool-result messages left intact.
 */
export const compactPrompt = (prompt: Prompt.Prompt, keepRecent: number) => {
  const withResults = prompt.content.flatMap((m, i) =>
    typeof m.content !== 'string' && m.content.some((p) => p.type === 'tool-result') ? [i] : [],
  )
  const compactable = new Set(withResults.slice(0, Math.max(0, withResults.length - keepRecent)))
  let changed = false
  const messages = prompt.content.map((m, i): Prompt.Message => {
    if (!compactable.has(i)) {
      return m
    }
    if (m.role === 'tool') {
      const content = m.content.map((p) => (p.type === 'tool-result' ? compactResult(p) : p))
      changed ||= content.some((p, j) => p !== m.content[j])
      return Prompt.toolMessage({ content, options: m.options })
    }
    if (m.role === 'assistant') {
      const content = m.content.map((p) => (p.type === 'tool-result' ? compactResult(p) : p))
      changed ||= content.some((p, j) => p !== m.content[j])
      return Prompt.assistantMessage({ content, options: m.options })
    }
    return m
  })
  return { prompt: Prompt.fromMessages(messages), changed }
}

/**
 * Make the chat history plus `extra` tokens (tools, schema, a follow-up prompt) fit the input
 * limit, compacting older tool outputs first and then all of them. Returns whether it fits.
 */
export const ensureFit = (ctx: ContextBudget, chat: Chat.Chat, extra: number) =>
  Effect.gen(function* () {
    for (const keep of [Infinity, 1, 0]) {
      if (keep !== Infinity) {
        const history = yield* Ref.get(chat.history)
        const { prompt, changed } = compactPrompt(history, keep)
        if (changed) {
          yield* Ref.set(chat.history, prompt)
        }
      }
      if (estimatePrompt(yield* Ref.get(chat.history)) + extra <= ctx.inputLimit) {
        return true
      }
    }
    return false
  })

/** Compact every tool output after a provider overflow; false when there was nothing left to shrink. */
export const compactAll = (chat: Chat.Chat) =>
  Effect.gen(function* () {
    const { prompt, changed } = compactPrompt(yield* Ref.get(chat.history), 0)
    if (changed) {
      yield* Ref.set(chat.history, prompt)
    }
    return changed
  })
