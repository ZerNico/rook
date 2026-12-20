import { reporting } from '../../../evals/scripted-provider'
// Offline regressions for the slice entry point of the manual slice benchmark: what one slice
// shows the investigator, that the review's safeguards hold, and that its answer handling is used.
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatRequest, Script } from '../../../evals/scripted-provider'
import { investigateSlice, runEffect, SLICE_ALLOWANCE } from '../src/index'
import { renderFile, toFileDiff } from '../src/diff'
import { INVESTIGATOR_SYSTEM, ASSESSMENT_RULE } from '../src/prompts'
import { sliceFile } from '../src/slice'
import { candidate, makeRepo, planned, startScriptedProvider, textOf } from './helpers'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn()
  }
})

const lines = (from: number, to: number, mark = '') =>
  Array.from({ length: to - from + 1 }, (_, i) => `export const v${from + i} = ${from + i}${mark}`)

// Two changed places far apart, so the diff has two hunks: lines 3-5 and lines 40-45.
const BASE = `${lines(1, 60).join('\n')}\n`
const HEAD = `${[...lines(1, 2), ...lines(3, 5, ' + early()'), ...lines(6, 39), ...lines(40, 45, ' + late()'), ...lines(46, 60)].join('\n')}\n`
const HELPER = `export const early = () => 1\nexport const late = () => 2\n`

const fixture = (extra: Record<string, string> = {}, changes: Record<string, string> = {}) =>
  makeRepo({
    base: { 'src/values.ts': BASE, 'src/helper.ts': HELPER, ...extra },
    changes: [{ 'src/values.ts': HEAD, ...changes }],
  })

const allowance = { ...SLICE_ALLOWANCE, maxTokens: 60_000, wallSeconds: 60 }

const setup = async (script: Script, repo = fixture()) => {
  const provider = await startScriptedProvider(script)
  cleanup.push(() => provider.close(), repo.cleanup)
  const input = {
    cwd: repo.dir,
    base: 'main',
    head: 'feature',
    title: 'Use helpers',
    model: { baseUrl: provider.baseUrl, model: 'scripted' },
  }
  return { provider, input }
}

const late = { path: 'src/values.ts', start: 38, end: 48 }
const issue = (line: number, over: Record<string, string> = {}) =>
  candidate({
    path: 'src/values.ts',
    line,
    title: `Value ${line} calls a helper at import time`,
    evidence: [`src/values.ts:${line} calls the helper`],
    ...over,
  })
const firstUser = (req: ChatRequest | undefined) =>
  textOf(req?.messages.find((m) => m.role === 'user') ?? { role: 'user' })

describe('a slice of a changed file', () => {
  const file = toFileDiff(
    { path: 'a.ts', status: 'modified', oldMode: '100644', newMode: '100644' },
    [
      '@@ -1,6 +1,7 @@ header',
      ' one',
      '-two',
      '+TWO',
      '+two and a half',
      ' three',
      ' four',
      '-five',
      '+FIVE',
      ' six',
    ].join('\n'),
  )
  if ('binary' in file) {
    throw new Error('fixture is not binary')
  }

  it('keeps the lines in the range with their numbers and a matching header', () => {
    const part = sliceFile(file, 1, 3)
    expect(part?.hunks.map((h) => h.header)).toEqual(['@@ -1,2 +1,3 @@ header'])
    expect([...(part?.added ?? [])]).toEqual([2, 3])
    expect(renderFile(part ?? file)).toBe(
      [
        '### a.ts (modified)',
        '@@ -1,2 +1,3 @@ header',
        '    1   one',
        '      - two',
        '    2 + TWO',
        '    3 + two and a half',
      ].join('\n'),
    )
    // A deleted line belongs to the head line that follows it.
    expect(sliceFile(file, 6, 7)?.hunks[0]).toMatchObject({ header: '@@ -5,2 +6,2 @@ header' })
    expect(sliceFile(file, 6, 6)?.hunks[0]?.lines.map((l) => l.kind)).toEqual(['del', 'add'])
    expect(sliceFile(file, 1, 99)?.hunks[0]?.lines).toEqual(file.hunks[0]?.lines)
  })

  it('is nothing when the range holds no changed line', () => {
    expect(sliceFile(file, 4, 5)).toBeUndefined()
    expect(sliceFile(file, 50, 60)).toBeUndefined()
  })
})

describe('slice investigation', () => {
  it('shows the investigator only the slice and returns the screened candidates', async () => {
    const { provider, input } = await setup(
      planned({
        turns: [[{ name: 'readFile', arguments: { path: 'src/helper.ts' } }]],
        final: {
          summary: 'Values.',
          walkthrough: [],
          candidates: [
            issue(41),
            // Not an added line: screening sets it aside, as in a review.
            issue(20, { title: 'An unchanged value is wrong' }),
          ],
        },
      }),
    )
    const result = await runEffect(investigateSlice(input, late, allowance))
    expect(result.candidates.map((c) => [c.path, c.line])).toEqual([['src/values.ts', 41]])
    expect(result.setAside).toEqual([
      {
        title: 'An unchanged value is wrong',
        reason:
          'Set aside because it points at src/values.ts:20, which is not an added line in the diff',
      },
    ])
    expect(result).toMatchObject({ requests: 3, toolCalls: 1 })
    expect(result.error).toBeUndefined()
    expect(result.inputTokens).toBeGreaterThan(0)
    expect(result.reads.join('\n')).toContain('src/helper.ts')
    // The review's own investigator prompt, the slice as the only part, and no verification.
    const [first] = provider.requests
    expect(textOf(first?.messages[0] ?? { role: 'system' })).toBe(
      `${INVESTIGATOR_SYSTEM}\n${ASSESSMENT_RULE}`,
    )
    const prompt = firstUser(first)
    expect(prompt).toContain('part 1 of 1')
    expect(prompt).toContain('"Use helpers"')
    expect(prompt).toContain('   41 + export const v41 = 41 + late()')
    expect(prompt).not.toContain('early()')
    expect(
      provider.requests.some((r) =>
        textOf(r.messages[0] ?? { role: 'system' }).includes('independent verifier'),
      ),
    ).toBe(false)
  })

  it('sends nothing when the repository review settings have errors', async () => {
    const { provider, input } = await setup(
      planned({}),
      fixture({ '.coderabbit.yaml': 'reviews:\n  path_filters: "!src/**"\n' }),
    )
    await expect(runEffect(investigateSlice(input, late, allowance))).rejects.toThrow(
      /review settings have errors.*path_filters must be a list/,
    )
    expect(provider.requests).toHaveLength(0)
  })

  it('refuses a slice of an excluded file and keeps excluded files from the tools', async () => {
    const repo = fixture(
      { '.coderabbit.yaml': 'reviews:\n  path_filters:\n    - "!src/secret/**"\n' },
      { 'src/secret/key.ts': 'export const key = "do-not-show"\n' },
    )
    const { provider, input } = await setup(
      planned({ turns: [[{ name: 'readFile', arguments: { path: 'src/secret/key.ts' } }]] }),
      repo,
    )
    await expect(
      runEffect(
        investigateSlice(input, { path: 'src/secret/key.ts', start: 1, end: 1 }, allowance),
      ),
    ).rejects.toThrow(/holds no changed line of a reviewed file/)
    expect(provider.requests).toHaveLength(0)
    // A range without a changed line is refused too.
    await expect(
      runEffect(investigateSlice(input, { ...late, start: 20, end: 30 }, allowance)),
    ).rejects.toThrow(/holds no changed line/)
    expect(provider.requests).toHaveLength(0)

    const result = await runEffect(investigateSlice(input, late, allowance))
    expect(result.toolCalls).toBe(1)
    expect(result.reads).toEqual([])
    expect(provider.raw.join('\n')).toContain('excluded by policy')
    expect(provider.raw.join('\n')).not.toContain('do-not-show')
  })

  it('stops a conversation that keeps calling tools at its limits', async () => {
    let n = 0
    const { provider, input } = await setup((req) =>
      reporting(req)
        ? {
            review: {
              summary: 'Values',
              walkthrough: [],
              candidates: [issue(42)],
              files: [{ id: 1, status: 'open' }],
            },
          }
        : {
            toolCalls: [
              {
                name: 'readFile',
                arguments: { path: 'src/values.ts', startLine: ++n, endLine: n },
              },
              {
                name: 'readFile',
                arguments: { path: 'src/values.ts', startLine: ++n, endLine: n },
              },
            ],
          },
    )
    const result = await runEffect(
      investigateSlice(input, late, { ...allowance, maxRequests: 4, maxToolCalls: 5 }),
    )
    expect(result.requests).toBeLessThanOrEqual(4)
    expect(result.toolCalls).toBeLessThanOrEqual(5)
    expect(provider.requests).toHaveLength(result.requests)
    expect(result.stopped).toBeDefined()
    expect(result.candidates.map((c) => c.line)).toEqual([42])

    // A token allowance below one round: the model answers from the slice alone.
    const tight = await setup(
      planned({ final: { summary: 'Values', walkthrough: [], candidates: [issue(43)] } }),
    )
    const blocked = await runEffect(
      investigateSlice(tight.input, late, { ...allowance, maxTokens: 1000 }),
    )
    expect(blocked).toMatchObject({ requests: 0, toolCalls: 0, stopped: 'tokens', candidates: [] })
    expect(tight.provider.requests).toHaveLength(0)
    const small = await runEffect(
      investigateSlice(tight.input, late, { ...allowance, maxTokens: 5000 }),
    )
    expect(small).toMatchObject({ requests: 1, toolCalls: 0 })
    expect(small.stopped).toBeUndefined()
    expect(small.candidates.map((c) => c.line)).toEqual([43])
  })

  it('retains a completed report when the next call is truncated', async () => {
    const { input } = await setup((_req, i) =>
      i === 0
        ? { toolCalls: [{ name: 'reportFinding', arguments: issue(41) }] }
        : { content: '', cut: true },
    )
    const result = await runEffect(investigateSlice(input, late, allowance))
    expect(result.candidates.map((c) => c.line)).toEqual([41])
    expect(result.stopped).toBeDefined()
  })

  it('accepts multiple reports and a finish without another request', async () => {
    const { input, provider } = await setup(() => ({
      review: {
        summary: 'Values',
        walkthrough: [],
        candidates: [
          ...Array.from({ length: 6 }, (_, i) => issue(40 + i)),
          issue(44, { title: 'Second independent defect' }),
        ],
      },
    }))
    const result = await runEffect(investigateSlice(input, late, allowance))
    expect(provider.requests).toHaveLength(1)
    expect(result.candidates).toHaveLength(7)
  })

  it('reports a provider failure with what the conversation used', async () => {
    const { input } = await setup(() => ({ status: 500, body: { error: { message: 'down' } } }))
    const result = await runEffect(investigateSlice(input, late, allowance))
    expect(result).toMatchObject({ candidates: [], stopped: 'provider' })
    expect(result.error).toBeDefined()
    expect(result.requests).toBeGreaterThan(0)
  })
})
