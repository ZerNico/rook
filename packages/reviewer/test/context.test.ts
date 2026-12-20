// Offline unit checks for per-request context budgeting: limits, overflow recognition, history
// compaction that keeps tool call/result pairs, and bounded diff views for tools and verifiers.
import { describe, expect, it } from 'vitest'
import { Prompt } from 'effect/ai'
import {
  OMITTED,
  compactPrompt,
  estimatePrompt,
  isContextOverflow,
  makeContextBudget,
} from '../src/context'
import { toFileDiff } from '../src/diff'
import { checkModelConfig, modelLimits } from '../src/model'
import { buildPolicy } from '../src/policy'
import { makeReader } from '../src/snapshot'
import type { Snapshot } from '../src/snapshot'

const model = { baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }

describe('model limits', () => {
  it('resolves manual, detected and assumed limits and rejects invalid ones', () => {
    expect(modelLimits(model)).toMatchObject({ contextWindowTokens: 32_768, source: 'assumed' })
    expect(
      modelLimits({ ...model, detectedLimits: { contextWindowTokens: 16_384 } }),
    ).toMatchObject({ contextWindowTokens: 16_384, source: 'detected' })
    // A detected route limit can only lower a manual window.
    expect(
      modelLimits({
        ...model,
        contextWindowTokens: 128_000,
        detectedLimits: { contextWindowTokens: 64_000 },
      }).contextWindowTokens,
    ).toBe(64_000)
    expect(() => checkModelConfig({ ...model, contextWindowTokens: 100 })).toThrow(
      /contextWindowTokens/,
    )
    expect(() =>
      checkModelConfig({ ...model, contextWindowTokens: 8192, maxOutputTokens: 8000 }),
    ).toThrow(/Reserve/)
  })

  it('does not consume the entire gateway input limit as a safety margin', () => {
    const ctx = makeContextBudget({
      contextWindowTokens: 1_000_000,
      maxInputTokens: 8192,
      maxOutputTokens: 2048,
    })
    expect(ctx.inputLimit).toBe(7680)
    expect(ctx.initialTarget).toBeLessThanOrEqual(ctx.inputLimit)
  })

  it('does not erase a small input allowance with the safety margin of a large output cap', () => {
    const ctx = makeContextBudget({
      contextWindowTokens: 1_000_000,
      maxInputTokens: 4096,
      maxOutputTokens: 128_000,
    })
    expect(ctx.inputLimit).toBe(3584)
    expect(ctx.initialTarget).toBeLessThanOrEqual(ctx.inputLimit)
  })

  it('reserves output room and a safety margin', () => {
    const ctx = makeContextBudget({
      contextWindowTokens: 10_000,
      maxInputTokens: 9000,
      maxOutputTokens: 2000,
    })
    expect(ctx.inputLimit).toBe(10_000 - 2000 - 512)
    expect(ctx.initialTarget).toBe(5500)
  })
})

const http = (status: number, message: string) => ({
  reason: { description: message, http: { response: { status } } },
})

describe('isContextOverflow', () => {
  it('recognizes provider length errors only on client errors', () => {
    expect(isContextOverflow(http(400, "This model's maximum context length is 8192 tokens"))).toBe(
      true,
    )
    expect(isContextOverflow(http(400, 'context_length_exceeded'))).toBe(true)
    expect(isContextOverflow(http(413, 'Request too large: prompt is too long'))).toBe(true)
    expect(isContextOverflow(http(400, 'Invalid tool schema'))).toBe(false)
    expect(isContextOverflow(http(500, 'maximum context length exceeded'))).toBe(false)
    expect(isContextOverflow(http(401, 'context length'))).toBe(false)
  })
})

describe('compactPrompt', () => {
  const prompt = Prompt.fromMessages([
    Prompt.systemMessage({ content: 'sys' }),
    Prompt.userMessage({ content: [Prompt.textPart({ text: 'review this' })] }),
    ...[1, 2, 3].flatMap((n) => [
      Prompt.assistantMessage({
        content: [
          Prompt.toolCallPart({
            id: `c${n}`,
            name: 'readFile',
            params: { path: `f${n}` },
            providerExecuted: false,
          }),
        ],
      }),
      Prompt.toolMessage({
        content: [
          Prompt.toolResultPart({
            id: `c${n}`,
            name: 'readFile',
            isFailure: false,
            providerExecuted: false,
            result: `f${n} @ head, lines 1-200 of 900\n${'x'.repeat(6000)}`,
          }),
        ],
      }),
    ]),
  ])

  it.each([
    { result: 'src/a.ts @ head, lines 1-1 of 1\n    1  ok', shrink: false },
    { result: 'Not queued. Report again with a relevant + line.', shrink: false },
    { result: `Read a file\n${'x'.repeat(1000)}${OMITTED}`, shrink: true },
  ])(
    'only compacts a tool response when the replacement is smaller (shrink: $shrink)',
    ({ result, shrink }) => {
      const original = Prompt.fromMessages([
        Prompt.toolMessage({
          content: [
            Prompt.toolResultPart({
              id: 'tool',
              name: 'readFile',
              isFailure: false,
              providerExecuted: false,
              result,
            }),
          ],
        }),
      ])
      const compacted = compactPrompt(original, 0)
      expect(compacted.changed).toBe(shrink)
      expect(estimatePrompt(compacted.prompt)).toBeLessThanOrEqual(estimatePrompt(original))
      if (!shrink) {
        expect(compacted.prompt.content).toEqual(original.content)
      }
    },
  )

  it('shrinks older tool output first and keeps every call paired with its result', () => {
    const before = estimatePrompt(prompt)
    const { prompt: compacted, changed } = compactPrompt(prompt, 1)
    expect(changed).toBe(true)
    expect(estimatePrompt(compacted)).toBeLessThan(before)
    const results = compacted.content.flatMap((m) =>
      m.role === 'tool' ? m.content.flatMap((p) => (p.type === 'tool-result' ? [p] : [])) : [],
    )
    expect(results.map((r) => r.id)).toEqual(['c1', 'c2', 'c3'])
    expect(String(results[0]?.result)).toBe(`f1 @ head, lines 1-200 of 900\n${OMITTED}`)
    expect(String(results[2]?.result)).toContain('x'.repeat(6000))
    const again = compactPrompt(compactPrompt(prompt, 0).prompt, 0)
    expect(again.changed).toBe(false)
  })
})

describe('bounded diff views', () => {
  const lines = Array.from(
    { length: 3000 },
    (_, i) => `+const value${i + 1} = ${i + 1} // ${'y'.repeat(20)}`,
  )
  const patch = `diff --git a/big.ts b/big.ts\n@@ -0,0 +1,3000 @@\n${lines.join('\n')}\n`
  const file = toFileDiff(
    { status: 'added', path: 'big.ts', oldMode: '000000', newMode: '100644' },
    patch,
  )
  if ('binary' in file) {
    throw new Error('unexpected binary')
  }
  const snapshot: Snapshot = {
    cwd: '/nonexistent',
    baseTip: 'a'.repeat(40),
    mergeBase: 'a'.repeat(40),
    head: 'b'.repeat(40),
    policy: buildPolicy(new Map()),
    files: [file],
    skipped: [],
    unifiedDiff: patch,
    inventory: '',
    policyLines: [],
  }
  const reader = makeReader(snapshot)

  it('pages getDiff without gaps or overlaps', () => {
    const seen: Array<number> = []
    let fromRow: number | undefined
    for (let page = 0; page < 100; page++) {
      const out = reader.getDiff('big.ts', fromRow)
      expect(out.length).toBeLessThan(17_000)
      seen.push(...[...out.matchAll(/^\s*(\d+) \+ /gm)].map((m) => Number(m[1])))
      const next = /call getDiff with fromRow (\d+)/.exec(out)
      if (!next) {
        break
      }
      fromRow = Number(next[1])
    }
    expect(seen).toEqual(Array.from({ length: 3000 }, (_, i) => i + 1))
  })

  it('shows the anchor of a verifier slice', () => {
    const out = reader.diffAround('big.ts', 2999, 4000)
    expect(out.length).toBeLessThan(4500)
    expect(out).toContain(' 2999 + const value2999')
    expect(out).toContain('earlier diff lines not shown')
  })
})
