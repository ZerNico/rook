// Offline regressions for evidence handling: partial tool output is labeled as partial, cited
// locations are checked against the snapshot, and only checkable locations are published.
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatRequest, Json, Script } from '../../../evals/scripted-provider'
import { reviewWith, runEffect } from '../src/index'
import { candidate, makeRepo, planned, startScriptedProvider, textOf } from './helpers'
import type { Plan } from './helpers'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn()
  }
})

// A fallback becomes a throw; one unchanged caller depends on it.
const STORE_BASE = `const cache = new Map<string, string>()
export function load(key: string): string {
  return cache.get(key) ?? ''
}
`
const STORE_HEAD = `const cache = new Map<string, string>()
export function load(key: string): string {
  const value = cache.get(key)
  if (value === undefined) throw new Error('missing')
  return value
}
`
const CALLER = `import { load } from './store'
export const title = () => load('title').toUpperCase()
`
const LONG = `export const banner = '${'x'.repeat(16_100)}'\n`
const MANY = Array.from({ length: 25 }, (_, i) => `export const m${i} = 'loadMarker'`).join('\n')
const WIDE = Array.from(
  { length: 300 },
  (_, i) => `// ${String(i).padStart(3, '0')} ${'w'.repeat(90)}`,
)
  .join('\n')
  .concat('\n')

const base = {
  'src/store.ts': STORE_BASE,
  'src/caller.ts': CALLER,
  'src/long.ts': LONG,
  'src/many.ts': `${MANY}\n`,
  'src/wide.ts': WIDE,
  '.env': 'TOKEN=abc\n',
}
const change = { 'src/store.ts': STORE_HEAD, 'src/banner.ts': LONG }

const setup = async (script: Script, files: Record<string, string> = base) => {
  const provider = await startScriptedProvider(script)
  const repo = makeRepo({ base: files, changes: [change] })
  cleanup.push(() => provider.close(), repo.cleanup)
  const model = { baseUrl: provider.baseUrl, model: 'scripted' }
  return { provider, input: { cwd: repo.dir, base: 'main', head: 'feature', model } }
}

const isVerifier = (req: ChatRequest) =>
  textOf(req.messages[0] ?? { role: 'system' }).includes('independent verifier')

const toolResults = (req: ChatRequest) =>
  req.messages.filter((m) => m.role === 'tool').map((m) => String(m.content))

describe('partial output is labeled', () => {
  it('marks clipped lines, unread ranges and capped searches in tool results and the diff', async () => {
    const { provider, input } = await setup(
      planned({
        turns: [
          [
            { name: 'readFile', arguments: { path: 'src/long.ts' } },
            { name: 'readFile', arguments: { path: 'src/wide.ts', startLine: 1, endLine: 300 } },
            { name: 'readFile', arguments: { path: 'src/caller.ts', startLine: 2, endLine: 1 } },
            { name: 'readFile', arguments: { path: 'src/caller.ts' } },
            { name: 'searchCode', arguments: { literal: 'loadMarker' } },
          ],
        ],
      }),
    )
    const result = await runEffect(reviewWith(input))
    expect(result.complete).toBe(false)
    expect(result.skipped).toContainEqual({
      path: 'src/banner.ts',
      reason: expect.stringContaining('source line limit'),
      lines: expect.any(Number),
    })
    expect(result.coverage?.reviewedLines).toBeLessThan(result.coverage?.changedLines ?? 0)
    // Parallel reads may finish in any order. Check every response, not its index.
    const outputs = toolResults(provider.requests.at(-1)!)
    expect(outputs).toHaveLength(5)
    expect(outputs).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^src\/long\.ts @ head[\s\S]*\[\.\.\. line truncated\]/),
        expect.stringMatching(/^src\/wide\.ts @ head, lines 1-\d+ of 300; lines \d+-300 not shown/),
        expect.stringContaining('Invalid range'),
        // A trailing newline does not count as an extra line.
        expect.stringMatching(/^src\/caller\.ts @ head, lines 1-2 of 2\n/),
        expect.stringContaining('only the first 20 matches per file are listed for src/many.ts'),
      ]),
    )
    const prompt = String(provider.requests[0].messages[1].content)
    expect(prompt).toContain('src/banner.ts')
    expect(prompt).toContain('[... line truncated]')
  })

  it('tells the model when trusted guidance was cut off', async () => {
    const { provider, input } = await setup(planned({}), {
      ...base,
      'AGENTS.md': `Check fallbacks.\n${'g'.repeat(20_000)}\n`,
    })
    await runEffect(reviewWith(input))
    const prompt = String(provider.requests[0].messages[1].content)
    expect(prompt).toContain('[Truncated by Rook: the rest of this file was not loaded.]')
    expect(prompt).toContain('## Policy loading notes')
    expect(prompt).toContain('AGENTS.md: truncated to 16000 characters')
  })
})

const finding = (over: Record<string, Json> = {}) =>
  candidate({
    path: 'src/store.ts',
    line: 4,
    title: 'load now throws for missing keys',
    trigger: 'A key that is not cached.',
    consequence: 'title() throws instead of returning an empty string.',
    explanation: 'The fallback became a throw and the caller has no catch.',
    evidence: [
      'src/store.ts:4 throws when the key is missing',
      'trust me, src/ghost.ts:9 does the same',
      'src/caller.ts:2 calls load without a catch',
    ],
    suggestion: null,
    ...over,
  })

/** Investigator plays `plan`; the verifier confirms with the given evidence entries. */
const withVerdict = (plan: Plan, evidence: Array<string>): Script => {
  const inner = planned(plan)
  return (req, index) =>
    isVerifier(req) && req.response_format
      ? {
          content: JSON.stringify({
            verdict: 'confirmed',
            reason: 'title() reaches the new throw.',
            evidence,
          }),
        }
      : inner(req, index)
}

describe('evidence', () => {
  it('rejects reversed and past-the-end ranges', async () => {
    const { input } = await setup(
      planned({
        final: {
          summary: 'load throws on a miss.',
          walkthrough: [],
          candidates: [
            finding({ title: 'Reversed', evidence: ['src/caller.ts:2-1 calls load'] }),
            // caller.ts has two lines; line 3 only exists if the final newline is miscounted.
            finding({ title: 'After last line', evidence: ['src/caller.ts:3 calls load'] }),
            finding({ title: 'Base range', evidence: ['src/store.ts:4-5@base returns'] }),
          ],
        },
      }),
    )
    const result = await runEffect(reviewWith(input))
    const reasons = Object.fromEntries(result.rejected.map((r) => [r.title, r.reason]))
    expect(reasons['Reversed']).toMatch(/invalid range/)
    expect(reasons['After last line']).toMatch(/past the end/)
    // store.ts has 4 lines at base and 6 at head: line 5 exists only at head.
    expect(reasons['Base range']).toMatch(/past the end/)
    expect(result.findings).toEqual([])
  })

  it('publishes only checkable locations from the candidate and the verifier', async () => {
    const { provider, input } = await setup(
      withVerdict(
        {
          final: {
            summary: 'load throws for uncached keys instead of returning an empty string.',
            walkthrough: [],
            candidates: [finding({ suggestion: "Catch the error in title() and return ''." })],
          },
        },
        [
          'src/caller.ts:2 calls load without a catch',
          'src/ghost.ts:1 does not exist',
          '.env:1 is excluded',
          'src/caller.ts:9 is past the end',
          'unlocated claim about src/store.ts:1',
          'src/store.ts:3@base returned a fallback',
          'src/caller.ts:1 imports load',
        ],
      ),
    )
    const result = await runEffect(reviewWith(input))
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0].evidence).toEqual([
      'src/store.ts:4 throws when the key is missing',
      'src/caller.ts:2 calls load without a catch',
      'src/store.ts:3@base returned a fallback',
      'Verification: title() reaches the new throw.',
    ])
    // The verifier sees what else changed and the proposed fix, not only the anchored file.
    const verifier = provider.requests.find(isVerifier)!
    const prompt = String(verifier.messages[1].content)
    expect(prompt).toContain('## Files changed in this review')
    expect(prompt).toContain('- src/banner.ts (added)')
    expect(prompt).toContain("Catch the error in title() and return ''.")
    expect(prompt.indexOf('## Files changed')).toBeLessThan(prompt.indexOf('## Claim to verify'))
  })
})
