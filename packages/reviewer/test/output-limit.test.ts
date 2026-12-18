// Offline regressions for replies that run into the output limit: the limit grows when nobody
// fixed it, a cut answer keeps the candidates it finished, and a full answer gets one follow-up.
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatRequest, Script } from '../../../evals/scripted-provider'
import { reviewWith, runEffect } from '../src/index'
import { CANDIDATE_LIMITS, boundCandidate, looksCut, salvageCandidates } from '../src/candidates'
import { acceptReply, growReply, makeContextBudget, refuseReply, replyLimit } from '../src/context'
import { modelLimits, replyCeiling } from '../src/model'
import {
  CANDIDATES_PER_ANSWER,
  COMPACT_INVESTIGATOR,
  FINAL_INVESTIGATION,
  INVESTIGATOR_SYSTEM,
  MORE_CANDIDATES,
  VERIFIER_SYSTEM,
  compactRetry,
} from '../src/prompts'
import { candidate, makeRepo, planned, startScriptedProvider, textOf } from './helpers'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn()
  }
})

// A type alias, not an interface, so a candidate is plain JSON for a scripted reply.
type Issue = {
  path: string
  line: number
  title: string
  severity: 'major'
  trigger: string
  consequence: string
  explanation: string
  evidence: Array<string>
  suggestion: string | null
}

const issue = (i: number, over: Partial<Issue> = {}): Issue => ({
  path: 'src/values.ts',
  line: i + 1,
  title: `Issue number ${i} breaks value ${i}`,
  severity: 'major',
  trigger: 'Any call.',
  consequence: 'Wrong value.',
  explanation: 'It changed.',
  evidence: [`src/values.ts:${i + 1} computes v${i}`],
  suggestion: null,
  ...over,
})

describe('salvaging a cut answer', () => {
  const full = { candidates: [issue(0), issue(1), issue(2)], summary: 'Values.', walkthrough: [] }

  it('keeps every finished candidate and stops at the unfinished one', () => {
    const text = JSON.stringify(full)
    const second = text.indexOf('"title":"Issue number 2')
    expect(salvageCandidates(text.slice(0, second + 20)).map((c) => c.line)).toEqual([1, 2])
    expect(salvageCandidates(text).map((c) => c.line)).toEqual([1, 2, 3])
    // Cut inside the first candidate, before the list, or with no list at all.
    expect(salvageCandidates(text.slice(0, 40))).toEqual([])
    expect(salvageCandidates('{"candid')).toEqual([])
    expect(salvageCandidates('')).toEqual([])
    expect(salvageCandidates('The change looks fine to me.')).toEqual([])
  })

  it('reads braces, brackets and quotes inside strings as text', () => {
    const tricky = issue(0, {
      explanation: String.raw`The map {a: [1]} is read as "x\\" and } ends early.`,
      evidence: [String.raw`src/values.ts:1 has }] and a \" quote`],
    })
    const text = `{"candidates":[${JSON.stringify(tricky)},{"path":"src/values.ts","line":2,"title":"cut }`
    expect(salvageCandidates(text)).toEqual([tricky])
  })

  it('stops at an entry that is not a candidate and keeps all that are', () => {
    const text = `{"candidates":[${JSON.stringify(issue(0))},{"path":"src/values.ts"},${JSON.stringify(issue(2))}]`
    expect(salvageCandidates(text).map((c) => c.line)).toEqual([1])
    // Every finished candidate is kept, however many the model wrote.
    const many = { candidates: Array.from({ length: 40 }, (_, i) => issue(i)) }
    expect(salvageCandidates(JSON.stringify(many))).toHaveLength(40)
  })

  it('tells an unfinished answer from one that is only invalid', () => {
    expect(looksCut('')).toBe(true)
    expect(looksCut('   ')).toBe(true)
    expect(looksCut('{"candidates":[{"path":"a')).toBe(true)
    expect(looksCut('{"candidates":"none"}')).toBe(false)
    expect(looksCut('```json\n{"candidates":[]}\n```')).toBe(false)
    // A syntax error in an answer that ends where its JSON ends is not a cut.
    expect(looksCut('{"candidates":[],}')).toBe(false)
    expect(looksCut('{"candidates":[{"path":"a"},],"summary":"x"}')).toBe(false)
    expect(looksCut('{"summary": "x" "notes": []}')).toBe(false)
    expect(looksCut('The change looks fine to me.')).toBe(false)
    // Cut between two values, inside an escape, or before a fence closes.
    expect(looksCut('{"candidates":[],"summary":"x"')).toBe(true)
    expect(looksCut('{"summary":"a \\')).toBe(true)
    expect(looksCut('```json\n{"candidates":[')).toBe(true)
  })
})

describe('candidate bounds', () => {
  it('leaves a short candidate as it is', () => {
    expect(boundCandidate(issue(0))).toEqual(issue(0))
  })

  it('cuts long fields at a sentence or a word and drops a suggestion that is too long', () => {
    const sentences = Array.from({ length: 80 }, (_, i) => `Sentence number ${i} says a thing.`)
    const long = boundCandidate(
      issue(0, {
        title: 'T'.repeat(500),
        trigger: 'word '.repeat(400),
        explanation: sentences.join(' '),
        evidence: Array.from({ length: 9 }, (_, i) => `src/values.ts:${i + 1} ${'x'.repeat(900)}`),
        suggestion: 's'.repeat(CANDIDATE_LIMITS.suggestion + 1),
      }),
    )
    expect(long.title.length).toBeLessThanOrEqual(CANDIDATE_LIMITS.title + 4)
    expect(long.trigger.length).toBeLessThanOrEqual(CANDIDATE_LIMITS.trigger + 4)
    expect(long.trigger.endsWith('word ...')).toBe(true)
    expect(long.explanation.length).toBeLessThanOrEqual(CANDIDATE_LIMITS.explanation)
    expect(long.explanation.endsWith('says a thing.')).toBe(true)
    expect(long.evidence).toHaveLength(CANDIDATE_LIMITS.evidenceEntries)
    // The location at the start of an entry survives the cut.
    expect(long.evidence[0]?.startsWith('src/values.ts:1 ')).toBe(true)
    expect(long.suggestion).toBeNull()
  })
})

const route = { baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }
const budgetOf = (config: Parameters<typeof modelLimits>[0]) =>
  makeContextBudget(modelLimits(config), replyCeiling(config))

describe('reply limit growth', () => {
  it('sends the reserve until a reply is cut, then what the window leaves free', () => {
    const ctx = budgetOf(route)
    expect(replyLimit(ctx, 2000)).toBe(4096)
    expect(replyLimit(ctx, 20_000)).toBe(4096)
    // A short request: the cut opens the free room, and the reserve stays as it is.
    expect(growReply(ctx, 2000)).toBe(true)
    expect(ctx.limits.maxOutputTokens).toBe(4096)
    expect(replyLimit(ctx, 2000)).toBe(16_384)
    // 32768 less two safety margins of 1639 and the request.
    expect(replyLimit(ctx, 20_000)).toBe(9490)
    expect(replyLimit(ctx, 27_000)).toBe(4096)
  })

  it('doubles the reserve once when the window has no free room for the request', () => {
    const ctx = budgetOf(route)
    const before = ctx.inputLimit
    expect(growReply(ctx, 26_000)).toBe(true)
    expect(ctx.limits.maxOutputTokens).toBe(8192)
    expect(ctx.inputLimit).toBe(before - 4096)
    // An initial prompt sized for the old limit still fits.
    expect(ctx.initialTarget).toBeLessThanOrEqual(ctx.inputLimit)
    expect(replyLimit(ctx, 26_000)).toBe(8192)
    // A quarter of the assumed window is the most the reserve takes.
    expect(growReply(ctx, 26_000)).toBe(false)
    expect(ctx.limits.maxOutputTokens).toBe(8192)
  })

  it('does not ask again when the cut request would get no larger limit', () => {
    const ctx = budgetOf(route)
    expect(growReply(ctx, 2000)).toBe(true)
    // Already at the most one request may ask for.
    expect(growReply(ctx, 2000)).toBe(false)
    expect(ctx.limits.maxOutputTokens).toBe(4096)
  })

  it('goes back for good when the provider refuses a larger limit', () => {
    const ctx = budgetOf(route)
    const before = ctx.inputLimit
    expect(growReply(ctx, 26_000)).toBe(true)
    expect(refuseReply(ctx, replyLimit(ctx, 26_000))).toBe(true)
    expect(ctx.limits.maxOutputTokens).toBe(4096)
    expect(ctx.inputLimit).toBe(before)
    expect(replyLimit(ctx, 2000)).toBe(4096)
    expect(growReply(ctx, 2000)).toBe(false)
    expect(growReply(ctx, 26_000)).toBe(false)
    // A failure at a limit the provider already answered is not a refusal of the limit.
    expect(refuseReply(ctx, 4096)).toBe(false)
  })

  it('keeps a larger limit the provider answered when it refuses a still larger one', () => {
    const ctx = budgetOf(route)
    expect(growReply(ctx, 26_000)).toBe(true)
    acceptReply(ctx, 8192)
    expect(replyLimit(ctx, 2000)).toBe(16_384)
    expect(refuseReply(ctx, 16_384)).toBe(true)
    expect(ctx.limits.maxOutputTokens).toBe(8192)
    expect(replyLimit(ctx, 2000)).toBe(8192)
  })

  it('never passes a limit the operator set', () => {
    const ctx = budgetOf({ ...route, maxOutputTokens: 4096, contextWindowTokens: 200_000 })
    expect(growReply(ctx, 2000)).toBe(false)
    expect(ctx.limits.maxOutputTokens).toBe(4096)
    expect(replyLimit(ctx, 2000)).toBe(4096)
  })

  it('uses what the provider reports from the start, without a try', () => {
    const reported = budgetOf({
      ...route,
      detectedLimits: { contextWindowTokens: 200_000, maxOutputTokens: 64_000 },
    })
    expect(reported.limits.maxOutputTokens).toBe(16_384)
    expect(replyLimit(reported, 2000)).toBe(16_384)
    expect(growReply(reported, 2000)).toBe(false)
    const small = budgetOf({
      ...route,
      detectedLimits: { contextWindowTokens: 32_768, maxOutputTokens: 64_000 },
    })
    expect(small.limits.maxOutputTokens).toBe(4096)
    // Free room is used from the first request.
    expect(replyLimit(small, 2000)).toBe(16_384)
    expect(replyLimit(small, 26_000)).toBe(4096)
    expect(growReply(small, 26_000)).toBe(true)
    expect(small.limits.maxOutputTokens).toBe(8192)
    // The provider stated its maximum, so a failure is not read as a refusal of the limit.
    expect(refuseReply(small, 8192)).toBe(false)
    // A provider maximum below the reserve stays the limit.
    const tiny = budgetOf({ ...route, detectedLimits: { maxOutputTokens: 2048 } })
    expect(tiny.limits.maxOutputTokens).toBe(2048)
    expect(replyLimit(tiny, 2000)).toBe(2048)
    expect(growReply(tiny, 2000)).toBe(false)
  })

  it('grows a default reserve on an operator window in steps up to the ceiling', () => {
    const ctx = budgetOf({ ...route, contextWindowTokens: 200_000 })
    // 200000 less two safety margins of 10000 leaves 180000 tokens for request and reply.
    expect(growReply(ctx, 176_000)).toBe(true)
    expect(ctx.limits.maxOutputTokens).toBe(8192)
    expect(growReply(ctx, 176_000)).toBe(true)
    expect(ctx.limits.maxOutputTokens).toBe(16_384)
    expect(growReply(ctx, 176_000)).toBe(false)
  })
})

const VALUES = Array.from({ length: 10 }, (_, i) => `export const v${i} = compute(${i})`).join('\n')

const valuesRepo = () =>
  makeRepo({
    base: { 'src/values.ts': 'export const v = 1\n' },
    changes: [{ 'src/values.ts': `${VALUES}\n` }],
  })

const isVerifier = (req: ChatRequest) =>
  textOf(req.messages[0] ?? { role: 'system' }).includes('independent verifier')
const lastUser = (req: ChatRequest) =>
  textOf(req.messages.findLast((m) => m.role === 'user') ?? { role: 'user' })

/** A change large enough that half of it is still worth a conversation. */
const LAST = 239
const LARGE = Array.from({ length: LAST + 1 }, (_, i) => `export const v${i} = compute(${i})`)
const largeRepo = () =>
  makeRepo({
    base: { 'src/values.ts': 'export const v = 1\n' },
    changes: [{ 'src/values.ts': `${LARGE.join('\n')}\n` }],
  })

const run = async (
  script: Script,
  model: Record<string, number> = {},
  repo: ReturnType<typeof makeRepo> = valuesRepo(),
  options: Parameters<typeof reviewWith>[1] = {},
) => {
  const provider = await startScriptedProvider(script)
  cleanup.push(() => provider.close(), repo.cleanup)
  const progress: Array<string> = []
  const result = await runEffect(
    reviewWith(
      {
        cwd: repo.dir,
        base: 'main',
        head: 'feature',
        model: { baseUrl: provider.baseUrl, model: 'scripted', ...model },
        onProgress: (p) => progress.push(p.message),
      },
      options,
    ),
  )
  const stops = (result.diagnostics?.stops ?? []).map((s) => `${s.stage}:${s.code}`)
  return { provider, result, progress, stops }
}

const answer = (candidates: ReadonlyArray<Issue>) =>
  JSON.stringify({ candidates, summary: 'Values.', notes: [], walkthrough: [] })

describe('a reply cut during the tool rounds', () => {
  it('asks again with a larger limit when nobody fixed it, and loses nothing', async () => {
    const finish = planned({
      final: { summary: 'Values.', walkthrough: [], candidates: [issue(0)] },
    })
    let first = true
    const { provider, result, progress, stops } = await run((req, i) => {
      if (first && !isVerifier(req) && !req.response_format) {
        first = false
        // What a model that spends its whole reply on reasoning returns: nothing, cut.
        return { content: '', cut: true }
      }
      return finish(req, i)
    })
    // A small request leaves the window free, so the next replies may use the reply maximum.
    expect(provider.requests.map((r) => r.max_tokens)).toEqual([
      4096, 16_384, 16_384, 16_384, 16_384,
    ])
    // The cut reply is not part of the conversation that continued.
    const again = provider.requests[1]
    expect(again?.messages.filter((m) => m.role === 'assistant')).toEqual([])
    expect(result.complete).toBe(true)
    expect(result.findings.map((f) => f.title)).toEqual(['Issue number 0 breaks value 0'])
    expect(stops).toEqual([])
    expect(progress).toContainEqual(
      'A model reply was cut at its length limit, so the next one may use up to 16384 tokens',
    )
  })

  it('keeps a limit the operator set and reports the cut reply', async () => {
    const finish = planned({
      final: { summary: 'Values.', walkthrough: [], candidates: [issue(0)] },
    })
    let first = true
    const { provider, stops, progress } = await run(
      (req, i) => {
        if (first && !isVerifier(req) && !req.response_format) {
          first = false
          return { content: '', cut: true }
        }
        return finish(req, i)
      },
      { maxOutputTokens: 4096 },
    )
    expect(new Set(provider.requests.map((r) => r.max_tokens))).toEqual(new Set([4096]))
    // Ten changed lines are too few to split, so the group is looked at a second time.
    expect(progress).toContain('Group 1 stopped early because the model reply hit its length limit')
    expect(stops).toContain('investigation:output')
  })

  it('goes back to the old limit when the provider refuses the larger one', async () => {
    const finish = planned({
      final: { summary: 'Values.', walkthrough: [], candidates: [issue(0)] },
    })
    let cuts = 0
    const { provider, result } = await run((req, i) => {
      if ((req.max_tokens ?? 0) > 4096) {
        return { status: 400, body: { error: { message: 'max_tokens is too large' } } }
      }
      if (!isVerifier(req) && !req.response_format && cuts++ < 2) {
        return { content: '', cut: true }
      }
      return finish(req, i)
    })
    const limits = provider.requests.map((r) => r.max_tokens)
    // One try with the larger limit, then the old one for the rest of the review, also after
    // the second cut reply.
    expect(limits.slice(0, 3)).toEqual([4096, 16_384, 4096])
    expect(limits.filter((n) => n !== 4096)).toHaveLength(1)
    expect(result.findings.map((f) => f.title)).toEqual(['Issue number 0 breaks value 0'])
  })
})

/** An answer with three candidates that the reply limit cut inside the third. */
const cutAfterTwo = () => {
  const text = answer([issue(0), issue(1), issue(2)])
  return text.slice(0, text.indexOf('"title":"Issue number 2') + 22)
}

describe('a final answer cut during the tool rounds', () => {
  it('keeps its finished candidates when the larger retry leaves them out', async () => {
    const verdicts = planned({})
    let investigatorReplies = 0
    const { provider, result } = await run((req, i) => {
      if (isVerifier(req)) {
        return verdicts(req, i)
      }
      // The model answers with its final JSON right away. The first reply is cut inside the
      // third candidate. The retry with the larger limit comes back complete, and empty.
      return investigatorReplies++ === 0
        ? { content: cutAfterTwo(), cut: true }
        : { content: answer([]) }
    })
    expect(provider.requests.slice(0, 2).map((r) => r.max_tokens)).toEqual([4096, 16_384])
    expect(result.findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([1, 2])
    expect(result.complete).toBe(true)
  })

  it('counts a candidate once when the retry states it again', async () => {
    const verdicts = planned({})
    let investigatorReplies = 0
    const { result } = await run((req, i) => {
      if (isVerifier(req)) {
        return verdicts(req, i)
      }
      return investigatorReplies++ === 0
        ? { content: cutAfterTwo(), cut: true }
        : { content: answer([issue(1), issue(2)]) }
    })
    expect(result.findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([1, 2, 3])
    expect(result.rejected).toEqual([])
  })
})

describe('a cut or invalid final answer', () => {
  it('keeps the finished candidates and asks only for the rest', async () => {
    const verdicts = planned({})
    let finals = 0
    const { provider, result, stops } = await run(
      (req, i) => {
        if (isVerifier(req) || !req.response_format) {
          return verdicts(req, i)
        }
        return finals++ === 0
          ? { content: cutAfterTwo(), cut: true }
          : { content: answer([issue(2), issue(0)]) }
      },
      { maxOutputTokens: 4096 },
    )
    const retry = provider.requests.filter((r) => !isVerifier(r) && r.response_format)[1]
    const asked = lastUser(retry ?? { model: '', messages: [] })
    expect(asked).toContain('Rook kept these 2 candidates from it. Do not repeat them:')
    expect(asked).toContain('- src/values.ts:1 "Issue number 0 breaks value 0"')
    expect(asked).toContain('- src/values.ts:2 "Issue number 1 breaks value 1"')
    expect(asked).toContain('List only candidates that are not in the kept list, at most 6')
    // The repeated candidate counts once.
    expect(result.findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([1, 2, 3])
    expect(result.complete).toBe(true)
    expect(stops).toEqual([])
  })

  it('grows the limit for the repair attempt when it may', async () => {
    const verdicts = planned({})
    let finals = 0
    const { provider, result } = await run((req, i) => {
      if (isVerifier(req) || !req.response_format) {
        return verdicts(req, i)
      }
      return finals++ === 0
        ? { content: cutAfterTwo(), cut: true }
        : { content: answer([issue(2)]) }
    })
    const finalsSent = provider.requests.filter((r) => !isVerifier(r) && r.response_format)
    expect(finalsSent.map((r) => r.max_tokens)).toEqual([4096, 16_384])
    expect(result.findings).toHaveLength(3)
  })

  it('still verifies the kept candidates when the repair attempt fails too', async () => {
    const later = planned({ final: { summary: 'Values.', walkthrough: [], candidates: [] } })
    const text = answer([issue(0), issue(0, { title: 'A second problem on the same line' })])
    const cut = text.slice(0, text.lastIndexOf('"trigger"'))
    let finals = 0
    const { result, stops } = await run(
      (req, i) => {
        if (isVerifier(req) || !req.response_format) {
          return later(req, i)
        }
        // Two unusable answers, then the second look answers properly.
        return finals++ < 2 ? { content: cut, cut: true } : later(req, i)
      },
      { maxOutputTokens: 4096 },
    )
    expect(result.findings.map((f) => f.title)).toEqual(['Issue number 0 breaks value 0'])
    expect(stops).toContain('investigation:invalid-output')
  })

  it('fails as before when an unusable answer holds no candidate', async () => {
    const later = planned({})
    const { result, stops } = await run(
      (req, i) =>
        isVerifier(req) || !req.response_format ? later(req, i) : { content: 'not json at all' },
      { maxOutputTokens: 4096 },
    ).catch((error: unknown) => ({ result: undefined, stops: [String(error)] }))
    expect(result?.findings ?? []).toEqual([])
    expect(stops.join(' ')).toMatch(/invalid-output|did not return a valid review/)
  })
})

const followUps = (requests: ReadonlyArray<ChatRequest>) =>
  requests.filter((r) => lastUser(r).includes('yours is full'))

/** A complete answer that does not parse: a comma before the closing brace. */
const trailingComma = (candidates: ReadonlyArray<Issue>) => `${answer(candidates).slice(0, -1)},}`

describe('a complete answer with a syntax error', () => {
  it('gets one format repair at the same limit, not a larger limit or smaller groups', async () => {
    const verdicts = planned({})
    let finals = 0
    const { provider, result, progress, stops } = await run(
      (req, i) => {
        if (isVerifier(req) || !req.response_format) {
          return verdicts(req, i)
        }
        return { content: finals++ === 0 ? trailingComma([issue(0)]) : answer([issue(0)]) }
      },
      {},
      largeRepo(),
    )
    expect(new Set(provider.requests.map((r) => r.max_tokens))).toEqual(new Set([4096]))
    expect(progress.filter((m) => /cut at its length limit|Split group/.test(m))).toEqual([])
    expect(provider.requests.filter((r) => !isVerifier(r))).toHaveLength(3)
    expect(result.findings.map((f) => f.line)).toEqual([1])
    expect(result.complete).toBe(true)
    expect(stops).toEqual([])
  })

  it('stays a format problem when the repair has the same error', async () => {
    const later = planned({ final: { summary: 'Values.', walkthrough: [], candidates: [] } })
    let finals = 0
    const { provider, progress, stops } = await run(
      (req, i) => {
        if (isVerifier(req) || !req.response_format) {
          return later(req, i)
        }
        // Two answers with a trailing comma, then the second look answers properly.
        return finals++ < 2 ? { content: trailingComma([]) } : later(req, i)
      },
      {},
      largeRepo(),
    )
    expect(new Set(provider.requests.map((r) => r.max_tokens))).toEqual(new Set([4096]))
    expect(progress.filter((m) => /cut at its length limit|Split group/.test(m))).toEqual([])
    expect(stops).toContain('investigation:invalid-output')
    expect(provider.requests.length).toBeLessThanOrEqual(6)
  })
})

describe('a full answer', () => {
  it('gets one follow-up for the candidates it had no room for', async () => {
    const verdicts = planned({})
    const first = Array.from({ length: CANDIDATES_PER_ANSWER }, (_, i) => issue(i))
    const { provider, result } = await run((req, i) => {
      if (isVerifier(req) || !req.response_format) {
        return verdicts(req, i)
      }
      return lastUser(req).includes('yours is full')
        ? // Two new ones and one the first answer already had.
          { content: JSON.stringify({ candidates: [issue(6), issue(0), issue(7)] }) }
        : { content: answer(first) }
    })
    expect(followUps(provider.requests)).toHaveLength(1)
    expect(lastUser(followUps(provider.requests)[0] ?? { model: '', messages: [] })).toBe(
      MORE_CANDIDATES,
    )
    expect(result.findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ])
    expect(result.complete).toBe(true)
  })

  it('keeps the first answer when the follow-up cannot be used', async () => {
    const verdicts = planned({})
    const first = Array.from({ length: CANDIDATES_PER_ANSWER }, (_, i) => issue(i))
    const { provider, result, stops } = await run(
      (req, i) => {
        if (isVerifier(req) || !req.response_format) {
          return verdicts(req, i)
        }
        if (lastUser(req).includes('yours is full')) {
          const text = JSON.stringify({ candidates: [issue(6), issue(7)] })
          return { content: text.slice(0, text.indexOf('"title":"Issue number 7')), cut: true }
        }
        return { content: answer(first) }
      },
      { maxOutputTokens: 4096 },
    )
    // One follow-up, no repair of it. The candidate it finished is kept.
    expect(followUps(provider.requests)).toHaveLength(1)
    expect(result.findings).toHaveLength(CANDIDATES_PER_ANSWER + 1)
    expect(result.complete).toBe(true)
    expect(stops).toEqual([])
  })

  it('keeps what a cut follow-up finished when its larger retry adds more', async () => {
    const verdicts = planned({})
    const first = Array.from({ length: CANDIDATES_PER_ANSWER }, (_, i) => issue(i))
    let asks = 0
    const { provider, result } = await run((req, i) => {
      if (isVerifier(req) || !req.response_format) {
        return verdicts(req, i)
      }
      if (!lastUser(req).includes('yours is full')) {
        return { content: answer(first) }
      }
      if (asks++ === 0) {
        // Candidate 7 is finished, candidate 8 is cut.
        const text = JSON.stringify({ candidates: [issue(6), issue(7)] })
        return { content: text.slice(0, text.indexOf('"title":"Issue number 7')), cut: true }
      }
      return { content: JSON.stringify({ candidates: [issue(7), issue(6)] }) }
    })
    const asked = followUps(provider.requests)
    expect(asked.map((r) => r.max_tokens)).toEqual([4096, 16_384])
    // The retry is told what Rook already has from the cut answer.
    expect(lastUser(asked[1] ?? { model: '', messages: [] })).toContain(
      '- src/values.ts:7 "Issue number 6 breaks value 6"',
    )
    expect(result.findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ])
    expect(result.rejected).toEqual([])
  })

  it('never drops candidates the model gave beyond the number Rook asked for', async () => {
    const verdicts = planned({})
    const first = Array.from({ length: CANDIDATES_PER_ANSWER + 2 }, (_, i) => issue(i))
    const more = Array.from({ length: CANDIDATES_PER_ANSWER + 1 }, (_, i) => issue(i + 8))
    const { provider, result } = await run(
      (req, i) => {
        if (isVerifier(req) || !req.response_format) {
          return verdicts(req, i)
        }
        return lastUser(req).includes('yours is full')
          ? { content: JSON.stringify({ candidates: more }) }
          : { content: answer(first) }
      },
      {},
      largeRepo(),
    )
    // Six is what Rook asks for, not a cap: eight from the answer and seven from the follow-up.
    expect(followUps(provider.requests)).toHaveLength(1)
    expect(result.findings).toHaveLength(15)
    expect(result.rejected).toEqual([])
  })

  it('asks for nothing more after an answer that is not full', async () => {
    const script = planned({
      final: {
        summary: 'Values.',
        walkthrough: [],
        candidates: Array.from({ length: CANDIDATES_PER_ANSWER - 1 }, (_, i) => issue(i)),
      },
    })
    const { provider, result } = await run(script)
    expect(followUps(provider.requests)).toHaveLength(0)
    expect(result.findings).toHaveLength(CANDIDATES_PER_ANSWER - 1)
    // A review without a cut reply never sends a larger limit.
    expect(new Set(provider.requests.map((r) => r.max_tokens))).toEqual(new Set([4096]))
  })
})

/** Whether a conversation is about the whole large file, not a part of it. */
const whole = (req: ChatRequest) => {
  const first = textOf(req.messages.find((m) => m.role === 'user') ?? { role: 'user' })
  return first.includes('compute(0)') && first.includes(`compute(${LAST})`)
}

describe('a group whose replies stay cut', () => {
  it('is reviewed again in smaller groups and completes', async () => {
    const pieces = planned({
      final: { summary: 'Values.', walkthrough: [], candidates: [issue(0)] },
    })
    const { provider, result, progress, stops } = await run(
      (req, i) =>
        // Every reply about the whole file is spent on reasoning. Half of it gets an answer.
        !isVerifier(req) && whole(req) ? { content: '', cut: true } : pieces(req, i),
      { maxOutputTokens: 4096 },
      largeRepo(),
    )
    expect(progress).toContainEqual(
      expect.stringMatching(
        /^Split group 1 into \d smaller groups because the model’s replies were cut at the length limit$/,
      ),
    )
    const investigations = provider.requests.filter((r) => !isVerifier(r))
    expect(investigations.some((r) => !whole(r))).toBe(true)
    // The limit the operator set is never passed.
    expect(new Set(provider.requests.map((r) => r.max_tokens))).toEqual(new Set([4096]))
    expect(result.complete).toBe(true)
    expect(result.coverage?.groupsPlanned).toBeGreaterThan(1)
    expect(result.coverage?.groupsCompleted).toBe(result.coverage?.groupsPlanned)
    expect(result.findings.map((f) => f.title)).toEqual(['Issue number 0 breaks value 0'])
    expect(stops).toEqual([])
  })

  it('keeps the candidates the cut conversation finished', async () => {
    const none = planned({ final: { summary: 'Values.', walkthrough: [], candidates: [] } })
    const again = planned({
      final: { summary: 'Values.', walkthrough: [], candidates: [issue(0)] },
    })
    const { result } = await run(
      (req, i) => {
        if (isVerifier(req) || !whole(req)) {
          // The smaller group that holds the first line reports issue 0 again.
          const first = textOf(req.messages.find((m) => m.role === 'user') ?? { role: 'user' })
          return first.includes('compute(0)') && !first.includes('Cross-part check')
            ? again(req, i)
            : none(req, i)
        }
        // The whole file: tool rounds end at once, and both answers are cut after two candidates.
        return req.response_format ? { content: cutAfterTwo(), cut: true } : { content: 'done' }
      },
      { maxOutputTokens: 4096 },
      largeRepo(),
    )
    // Issue 0 comes back from a smaller group and counts once. Issue 1 only the cut answer had.
    expect(result.findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([1, 2])
    expect(result.rejected).toEqual([])
    expect(result.complete).toBe(true)
  })
})

const firstUser = (req: ChatRequest) =>
  textOf(req.messages.find((m) => m.role === 'user') ?? { role: 'user' })

describe('candidates of a conversation that did not finish', () => {
  it('survive a context overflow on the repair request', async () => {
    const none = planned({ final: { summary: 'Values.', walkthrough: [], candidates: [] } })
    const { result, progress } = await run(
      (req, i) => {
        if (isVerifier(req) || !whole(req)) {
          return none(req, i)
        }
        if (!req.response_format) {
          return { content: 'done' }
        }
        // The answer is cut after two candidates, and the provider rejects the repair request.
        return lastUser(req).includes('Your previous answer could not be used')
          ? {
              status: 400,
              body: { error: { message: 'This request exceeds the maximum context length' } },
            }
          : { content: cutAfterTwo(), cut: true }
      },
      { maxOutputTokens: 4096 },
      largeRepo(),
    )
    expect(progress).toContainEqual(
      expect.stringContaining('because the provider said the request was too large'),
    )
    // The smaller groups found nothing. The two candidates still reach verification.
    expect(result.findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([1, 2])
    expect(result.complete).toBe(true)
  })

  it('stay when a smaller group restates one with evidence that does not exist', async () => {
    const none = planned({ final: { summary: 'Values.', walkthrough: [], candidates: [] } })
    const broken = planned({
      final: {
        summary: 'Values.',
        walkthrough: [],
        candidates: [issue(0, { evidence: ['src/values.ts:9999 computes v0'] })],
      },
    })
    const { result } = await run(
      (req, i) => {
        if (isVerifier(req) || !whole(req)) {
          const first = firstUser(req)
          return first.includes('compute(0)') && !first.includes('Cross-part check')
            ? broken(req, i)
            : none(req, i)
        }
        return req.response_format ? { content: cutAfterTwo(), cut: true } : { content: 'done' }
      },
      { maxOutputTokens: 4096 },
      largeRepo(),
    )
    // The restated candidate is set aside for its evidence. The one it restated is still valid.
    expect(result.findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([1, 2])
    expect(result.rejected.map((r) => r.reason)).toEqual([
      expect.stringMatching(/^Set aside because /),
    ])
  })

  it('are verified even when no group could be reviewed afterwards', async () => {
    const verdicts = planned({})
    const { result } = await run(
      (req, i) => {
        if (isVerifier(req)) {
          return verdicts(req, i)
        }
        if (!whole(req)) {
          // Every smaller group fails at the provider.
          return { status: 500, body: { error: { message: 'upstream failed' } } }
        }
        return req.response_format ? { content: cutAfterTwo(), cut: true } : { content: 'done' }
      },
      { maxOutputTokens: 4096 },
      largeRepo(),
    )
    expect(result.findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([1, 2])
    expect(result.complete).toBe(false)
    expect(result.coverage?.reviewedLines).toBe(0)
    expect(result.skipped.map((s) => s.path)).toContain('src/values.ts')
    expect(result.summary).toContain('This review is incomplete.')
  })
})

describe('answer limit wording', () => {
  it('tells the investigator how many candidates one answer holds', () => {
    for (const text of [INVESTIGATOR_SYSTEM, FINAL_INVESTIGATION]) {
      expect(text).toContain(
        'One answer holds at most 6 candidates. When you have more, list the 6 most severe and Rook asks for the rest.',
      )
    }
    expect(COMPACT_INVESTIGATOR).toContain('List at most 6 candidates in one answer.')
  })

  it('keeps the retry and follow-up requests free of semicolons and long dashes', () => {
    for (const text of [
      MORE_CANDIDATES,
      compactRetry(FINAL_INVESTIGATION, []),
      compactRetry(
        FINAL_INVESTIGATION,
        [candidate()].map((c) => ({ ...c, line: 10 })),
      ),
    ]) {
      expect(text).not.toMatch(/[;–—]/)
    }
    expect(compactRetry('Finish.', [])).not.toContain('Rook kept')
    expect(compactRetry('Finish.', [])).toContain('List your candidates, at most 6')
  })
})

describe('what counts as a defect', () => {
  it('leaves repeated or slower work to the author unless something ends up wrong', () => {
    expect(INVESTIGATOR_SYSTEM).toContain(
      'The consequence must be something that ends up wrong. Work that is only repeated, slower or heavier than it could be, such as a retry without a pause, is a "consider" remark.',
    )
    expect(INVESTIGATOR_SYSTEM).toContain(
      'It becomes a defect only when a documented limit or contract requires the missing behavior, or when it can hang, leak or exhaust a resource.',
    )
    expect(COMPACT_INVESTIGATOR).toContain(
      'Work that is only repeated, slower or heavier than it could be is not a defect',
    )
    expect(VERIFIER_SYSTEM).toContain(
      'The only consequence is work that is repeated, slower or heavier than it could be. Nothing ends up wrong, stuck, leaked or exhausted, and no documented limit or contract is broken.',
    )
    // The defect list itself is unchanged.
    expect(INVESTIGATOR_SYSTEM).toContain(
      'Lifetime and limits: unbounded caches, queues or buffers, missing timeouts, slow work under a lock.',
    )
  })

  it('has the verifier decide when the missing code is not in the repository', () => {
    expect(VERIFIER_SYSTEM).toContain(
      'Code that is not in the repository, such as an external library or a function that is only declared, is not code you could not read.',
    )
    expect(VERIFIER_SYSTEM).toContain(
      'When the changed code has callers or consumers in the repository and the failure depends on what one of them passes or does, the trigger must be reachable through at least one of them. Reject the claim when every one of them is safe.',
    )
    expect(VERIFIER_SYSTEM).toContain(
      'Answer "insufficient" instead when the decision depends on code you could not read or on output marked incomplete.',
    )
  })

  it('does not rule out a function that fails on its own for having no caller', () => {
    // A missing caller rules a claim out only when the failure is about what a caller does.
    expect(VERIFIER_SYSTEM).not.toContain(
      'When the failure needs a caller or consumer and none in the repository is affected',
    )
    expect(VERIFIER_SYSTEM).toContain(
      'Code that nothing in the repository calls, such as an entry point, is called from outside. Judge it on the inputs and state it accepts, and do not reject a claim about it for having no caller.',
    )
    // Callers that exist still decide: a caller that could pass something else is not a trigger.
    expect(VERIFIER_SYSTEM).not.toContain('Exported code and entry points are called from outside.')
    expect(VERIFIER_SYSTEM).toContain(
      'A caller that does not exist, or an input that no existing caller passes, is not a trigger.',
    )
  })
})
