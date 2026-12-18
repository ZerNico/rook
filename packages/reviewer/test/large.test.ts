// End-to-end large-review behavior against a local scripted provider: planned parts in fresh
// conversations, per-request fit and output caps, overflow recovery, partial coverage and budgets.
import { afterEach, describe, expect, it } from 'vitest'
import { hasCompleteCoverage } from '@rook/core'
import type { Progress } from '@rook/core'
import { makeContextBudget, tokensToBytes } from '../src/context'
import { reviewWith, runEffect } from '../src/index'
import type { ChatRequest, ScriptReply } from '../../../evals/scripted-provider'
import { isAssessment, makeRepo, startScriptedProvider, statuses, textOf } from './helpers'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn()
  }
})

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })

const MARKER = 'BUG_MARKER'
const SMALL = { contextWindowTokens: 8192, maxOutputTokens: 1024 }

const userText = (req: ChatRequest) =>
  textOf(req.messages.find((m) => m.role === 'user') ?? { role: 'user' })
const kindOf = (req: ChatRequest) =>
  textOf(req.messages[0] ?? { role: 'system' }).includes('independent verifier')
    ? 'verify'
    : userText(req).includes('## Cross-part check')
      ? 'synthesis'
      : 'part'

/** Paths in a prompt's numbered inventory, and the anchor of the marker line if present. */
const inventoryOf = (prompt: string) => {
  const paths: Array<string> = []
  let marker: { path: string; line: number } | undefined
  let current = ''
  for (const line of prompt.split('\n')) {
    const file = /^### File \d+: (?:\S+ -> )?(\S+) \(/.exec(line)
    if (file?.[1]) {
      current = file[1]
      paths.push(current)
    }
    const added = /^\s*(\d+) \+ .*BUG_MARKER/.exec(line)
    if (added?.[1] && !marker) {
      marker = { path: current, line: Number(added[1]) }
    }
  }
  return { paths, marker }
}

const OVERFLOW = {
  status: 400,
  body: {
    error: {
      message:
        "This model's maximum context length is 8192 tokens. Please reduce the length of the messages.",
      type: 'invalid_request_error',
      code: 'context_length_exceeded',
    },
  },
} as const

/**
 * Investigators answer without tools and report the marker line if their part shows it; the
 * verifier confirms. `override` can replace any reply.
 */
const script =
  (override?: (req: ChatRequest, kind: string) => ScriptReply | undefined) =>
  (req: ChatRequest): ScriptReply => {
    const kind = kindOf(req)
    const custom = override?.(req, kind)
    if (custom) {
      return custom
    }
    if (!req.response_format) {
      return { content: 'done' }
    }
    if (kind === 'verify') {
      return { content: JSON.stringify({ verdict: 'confirmed', reason: 'scripted', evidence: [] }) }
    }
    const { paths, marker } = inventoryOf(userText(req))
    return {
      content: JSON.stringify({
        summary:
          kind === 'synthesis' ? 'Whole change summary.' : `Part with ${paths.length} files.`,
        walkthrough: paths.map((path) => ({ path, description: 'changed' })),
        ...(isAssessment(req.response_format)
          ? statuses(
              paths.length,
              paths.map((_, i) => i + 1),
            )
          : null),
        candidates: marker
          ? [
              {
                path: marker.path,
                line: marker.line,
                title: 'Marker breaks callers',
                severity: 'major',
                trigger: 'Any call.',
                consequence: 'Wrong result.',
                explanation: 'The marker line is wrong.',
                evidence: [`${marker.path}:${marker.line} adds the marker`],
                suggestion: null,
              },
            ]
          : [],
      }),
    }
  }

const moduleFile = (i: number, lines = 30) =>
  Array.from(
    { length: lines },
    (_, j) => `export const value_${i}_${j} = ${j} // filler text`,
  ).join('\n') + '\n'

const setup = async (
  reply: ReturnType<typeof script> | ((req: ChatRequest) => ScriptReply | Promise<ScriptReply>),
  spec: Parameters<typeof makeRepo>[0],
  limits: { contextWindowTokens?: number; maxOutputTokens?: number } = {},
) => {
  const provider = await startScriptedProvider(reply)
  const repo = makeRepo(spec)
  cleanup.push(() => provider.close(), repo.cleanup)
  const model = { baseUrl: provider.baseUrl, model: 'scripted', ...limits }
  return { provider, input: { cwd: repo.dir, base: 'main', head: 'feature', model } }
}

/** Twelve 30-line modules: too large for one 8k-window request, a few parts when planned. */
/** Parts that hold src/mod0.ts. */
const greedy = (req: ChatRequest) => inventoryOf(userText(req)).paths.includes('src/mod0.ts')

const twelve = (marked = 7) => ({
  base: { 'README.md': 'x\n' },
  changes: [
    Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [
        `src/mod${i}.ts`,
        i === marked
          ? moduleFile(i).replace(`value_${i}_20 = 20`, `value_${i}_20 = ${MARKER}`)
          : moduleFile(i),
      ]),
    ),
  ],
})

/** Adds release notes to each part and synthesis answer of the default script. */
const withNotes =
  (lose?: string) =>
  (req: ChatRequest): ScriptReply => {
    const kind = kindOf(req)
    const { paths } = inventoryOf(userText(req))
    if (kind === 'part' && lose && paths.includes(lose)) {
      return { status: 422, body: { error: { message: 'unprocessable' } } }
    }
    const reply = script()(req)
    if (kind === 'verify' || !req.response_format || typeof reply !== 'object') {
      return reply
    }
    if (!('content' in reply)) {
      return reply
    }
    const notes =
      kind === 'synthesis'
        ? [{ kind: 'feature', text: 'Every module now exports its values.' }]
        : [
            { kind: 'chore', text: 'Module values are regenerated.' },
            { kind: 'tests', text: `Covers ${paths[0] ?? 'nothing'}.` },
          ]
    return { content: JSON.stringify({ ...JSON.parse(reply.content), notes }) }
  }

describe('large reviews', () => {
  it('reviews 320 files, a huge new file and a tiny change in a giant file in fitting parts', async () => {
    const giant =
      Array.from({ length: 20_000 }, (_, i) => `export const g${i} = ${i}`).join('\n') + '\n'
    const huge = Array.from({ length: 3000 }, (_, i) =>
      i === 2989
        ? `export const h${i} = ${MARKER}`
        : `export const h${i} = ${i} // generated value`,
    ).join('\n')
    const files: Record<string, string | null> = {
      'src/giant.ts': giant.replace('export const g15000 = 15000', 'export const g15000 = -1'),
      'src/huge.ts': `${huge}\n`,
      'old/gone.ts': null,
      'old/moved.ts': null,
      'new/moved.ts': `${moduleFile(999)}export const extra = 1\n`,
    }
    for (let i = 0; i < 320; i++) {
      files[`src/m/mod${i}.ts`] = moduleFile(i, 12)
    }
    const { provider, input } = await setup(script(), {
      base: {
        'src/giant.ts': giant,
        'old/gone.ts': 'export const gone = 1\n',
        'old/moved.ts': moduleFile(999),
      },
      changes: [files],
    })
    const progress: Array<Progress> = []
    const result = await runEffect(reviewWith({ ...input, onProgress: (p) => progress.push(p) }))
    expect(result.skipped).toEqual([])
    expect(result.complete).toBe(true)
    const coverage = result.coverage!
    expect(coverage.groupsPlanned).toBeGreaterThan(1)
    expect(coverage).toMatchObject({
      groupsCompleted: coverage.groupsPlanned,
      filesPlanned: 324,
      filesCompleted: 324,
      reviewedLines: coverage.changedLines,
      contextRetries: 0,
      contextWindowTokens: 32_768,
    })
    // The regression at the end of one huge hunk is anchored at its original line.
    expect(result.findings.map((f) => [f.path, f.line])).toEqual([['src/huge.ts', 2990]])
    // Each part is a fresh conversation; every changed file appears in exactly one part.
    const parts = provider.requests.filter((r) => kindOf(r) === 'part' && !r.response_format)
    expect(parts.length).toBe(coverage.groupsPlanned)
    const seen = parts.flatMap((r) => inventoryOf(userText(r)).paths)
    expect(seen.filter((p) => p.startsWith('src/m/')).sort()).toEqual(
      Array.from({ length: 320 }, (_, i) => `src/m/mod${i}.ts`).sort(),
    )
    expect(seen).toEqual(expect.arrayContaining(['src/giant.ts', 'old/gone.ts', 'new/moved.ts']))
    // The tiny change in the giant file is sent as its hunk, not the whole file.
    expect(parts.some((r) => userText(r).includes('export const g15000 = -1'))).toBe(true)
    expect(parts.every((r) => !userText(r).includes('export const g100 = 100'))).toBe(true)
    // Every request fits the window and carries the output cap.
    const { inputLimit } = makeContextBudget({
      contextWindowTokens: 32_768,
      maxInputTokens: Infinity,
      maxOutputTokens: 4096,
    })
    for (const [i, req] of provider.requests.entries()) {
      const bytes = req.messages.reduce((n, m) => n + Buffer.byteLength(textOf(m)), 0)
      expect(bytes).toBeLessThanOrEqual(tokensToBytes(inputLimit))
      expect(JSON.parse(provider.raw[i] ?? '{}')).toMatchObject({ max_tokens: 4096 })
    }
    // A bounded cross-part check and a verifier that sees only the relevant slice.
    expect(provider.requests.some((r) => kindOf(r) === 'synthesis')).toBe(true)
    expect(result.summary).toBe('Whole change summary.')
    const verifier = provider.requests.find((r) => kindOf(r) === 'verify')!
    expect(userText(verifier)).toContain(` 2990 + export const h2989 = ${MARKER}`)
    expect(Buffer.byteLength(userText(verifier))).toBeLessThan(40_000)
    const investigating = progress.filter(
      (p) => p.phase === 'investigating' && p.total !== undefined,
    )
    expect(investigating.at(-1)).toMatchObject({
      completed: coverage.groupsPlanned,
      total: coverage.groupsPlanned,
    })
    expect(result.walkthrough.length).toBe(324)
  }, 60_000)

  it('keeps the single-request fast path for small changes', async () => {
    const { provider, input } = await setup(script(), {
      base: { 'a.ts': 'export const a = 1\n' },
      changes: [{ 'a.ts': `export const a = ${MARKER}\n` }],
    })
    const result = await runEffect(reviewWith(input))
    expect(result.coverage).toMatchObject({
      groupsPlanned: 1,
      groupsCompleted: 1,
      changedLines: 2,
      reviewedLines: 2,
    })
    expect(provider.requests.filter((r) => kindOf(r) === 'synthesis')).toHaveLength(0)
    expect(userText(provider.requests[0])).toContain('## Change under review (1 files')
  })

  it('compacts tool history and retries once when the provider reports an overflow after tool calls', async () => {
    let rejected = 0
    const { provider, input } = await setup(
      script((req, kind) => {
        if (kind !== 'part' || req.response_format) {
          return undefined
        }
        const tools = req.messages.filter((m) => m.role === 'tool')
        if (tools.length === 0) {
          return {
            toolCalls: [
              { name: 'readFile', arguments: { path: 'src/mod0.ts' } },
              { name: 'getDiff', arguments: { path: 'src/mod1.ts' } },
            ],
          }
        }
        if (tools.some((m) => !textOf(m).includes('[output omitted'))) {
          rejected++
          return OVERFLOW
        }
        return { content: 'done' }
      }),
      {
        base: { 'README.md': 'x\n' },
        changes: [{ 'src/mod0.ts': moduleFile(0), 'src/mod1.ts': moduleFile(1) }],
      },
      SMALL,
    )
    const result = await runEffect(reviewWith(input))
    expect(rejected).toBe(1)
    expect(result.complete).toBe(true)
    expect(result.coverage).toMatchObject({
      groupsPlanned: 1,
      groupsCompleted: 1,
      contextRetries: 1,
    })
    // The retried request keeps every tool call paired with its (compacted) result.
    const retried = provider.requests.find((r) =>
      r.messages.some((m) => m.role === 'tool' && textOf(m).includes('[output omitted')),
    )!
    const calls = retried.messages.flatMap((m) => (m.tool_calls ?? []).map((c) => c.id))
    const results = retried.messages.flatMap((m) =>
      m.role === 'tool' && m.tool_call_id ? [m.tool_call_id] : [],
    )
    expect(results.sort()).toEqual(calls.sort())
    const outputs = retried.messages.filter((m) => m.role === 'tool').map(textOf)
    expect(outputs).toContain(
      'src/mod0.ts @ head, lines 1-30 of 30\n[output omitted to fit the context window; call the tool again if needed]',
    )
  })

  it('splits only the part the provider rejects as too long and reviews the pieces', async () => {
    const { provider, input } = await setup(
      script((req, kind) =>
        kind === 'part' && Buffer.byteLength(userText(req)) > 6000 ? OVERFLOW : undefined,
      ),
      twelve(),
    )
    const result = await runEffect(reviewWith(input))
    const coverage = result.coverage!
    expect(result.complete).toBe(true)
    expect(coverage.contextRetries).toBeGreaterThan(0)
    expect(coverage.groupsPlanned).toBeGreaterThan(1)
    expect(coverage).toMatchObject({ groupsCompleted: coverage.groupsPlanned, filesCompleted: 12 })
    expect(coverage.reviewedLines).toBe(coverage.changedLines)
    expect(result.findings.map((f) => [f.path, f.line])).toEqual([['src/mod7.ts', 21]])
    // No replay: each completed part asked for exactly one result.
    const finals = provider.requests.filter((r) => kindOf(r) === 'part' && r.response_format)
    expect(finals).toHaveLength(coverage.groupsCompleted)
  })

  it('fails after a bounded number of attempts when nothing ever fits', async () => {
    const { provider, input } = await setup(
      script((_req, kind) => (kind === 'part' ? OVERFLOW : undefined)),
      twelve(),
      SMALL,
    )
    await expect(runEffect(reviewWith(input))).rejects.toThrow(/context window/)
    expect(provider.requests.length).toBeLessThan(40)
  })

  it('preserves completed parts and reports a lost part as incomplete coverage', async () => {
    const { input } = await setup(
      script((req, kind) =>
        kind === 'part' && inventoryOf(userText(req)).paths.includes('src/mod1.ts')
          ? { status: 422, body: { error: { message: 'unprocessable GATEWAY_INTERNAL_DETAIL' } } }
          : undefined,
      ),
      twelve(),
      SMALL,
    )
    const result = await runEffect(reviewWith(input))
    const coverage = result.coverage!
    expect(coverage.groupsPlanned).toBeGreaterThan(1)
    expect(coverage.groupsCompleted).toBe(coverage.groupsPlanned - 1)
    expect(coverage.reviewedLines).toBeLessThan(coverage.changedLines)
    expect(result.complete).toBe(false)
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        {
          path: 'src/mod1.ts',
          reason: expect.stringMatching(/^not reviewed: /),
          lines: expect.any(Number),
        },
      ]),
    )
    expect(result.summary).toMatch(
      /This review is incomplete\. .*1 of \d+ groups could not be reviewed\. The model provider returned an error\./,
    )
    // The summary can be posted, so it only uses Rook's own wording. The provider's text stays
    // in the private per-file reason.
    expect(result.summary).not.toContain('GATEWAY_INTERNAL_DETAIL')
    expect(result.skipped.find((s) => s.path === 'src/mod1.ts')?.reason).toContain(
      'GATEWAY_INTERNAL_DETAIL',
    )
    expect(result.findings.map((f) => [f.path, f.line])).toEqual([['src/mod7.ts', 21]])
  })

  describe('grouped summary across parts', () => {
    it('merges, de-duplicates and orders notes from the synthesis and every part', async () => {
      const { provider, input } = await setup(withNotes(), twelve(-1), SMALL)
      const result = await runEffect(reviewWith(input))
      expect(result.complete).toBe(true)
      expect(provider.requests.some((r) => kindOf(r) === 'synthesis')).toBe(true)
      const lines = result.summary.split('\n')
      expect(lines[0]).toBe('* **New Features**')
      expect(lines[1]).toBe('  * Every module now exports its values.')
      expect(lines.filter((l) => l === '* **Chores**')).toHaveLength(1)
      expect(lines.filter((l) => l === '  * Module values are regenerated.')).toHaveLength(1)
      expect(lines.indexOf('* **Tests**')).toBeLessThan(lines.indexOf('* **Chores**'))
      expect(lines.filter((l) => l.startsWith('  * ')).length).toBeLessThanOrEqual(12)
      expect(lines.filter((l) => l.startsWith('  * Covers ')).length).toBeLessThanOrEqual(5)
      // The parts' notes reach the cross-part check.
      const synthesis = provider.requests.find((r) => kindOf(r) === 'synthesis')!
      expect(userText(synthesis)).toContain('- note (chore): Module values are regenerated.')
    })

    it('puts the incomplete sentence after the list', async () => {
      const { input } = await setup(withNotes('src/mod1.ts'), twelve(-1), SMALL)
      const result = await runEffect(reviewWith(input))
      expect(result.complete).toBe(false)
      expect(result.summary).toMatch(
        /^\* \*\*Tests\*\*\n(?: {2}\* .+\n)+\n\* \*\*Chores\*\*\n {2}\* Module values are regenerated\.\n\nThis review is incomplete\. .*could not be reviewed/,
      )
    })
  })

  it('stops planning parts at the request budget and keeps room for verification', async () => {
    const { provider, input } = await setup(script(), twelve(0), SMALL)
    const result = await runEffect(reviewWith(input, { budget: { maxRequests: 6 } }))
    const coverage = result.coverage!
    expect(coverage.groupsCompleted).toBeGreaterThan(0)
    expect(coverage.groupsCompleted).toBeLessThan(coverage.groupsPlanned)
    expect(result.complete).toBe(false)
    expect(result.summary).toMatch(/Request or token budget exhausted before review started/)
    expect(result.findings.map((f) => f.path)).toEqual(['src/mod0.ts'])
    expect(provider.requests.length).toBeLessThanOrEqual(6)
  })

  it('reclaims unused verification headroom for parts that need more context, within the hard limits', async () => {
    // A small model keeps asking for context, so no part finishes cleanly and
    // the clean-group reclaim never applies. Only measured reclaim helps.
    const budget = { maxRequests: 24, maxToolCalls: 48, maxVerifications: 2 }
    let reads = 0
    const { provider, input } = await setup(
      script((req, kind) => {
        if (kind !== 'part') {
          return undefined
        }
        if (!req.response_format) {
          const startLine = 1 + (reads++ % 20)
          return {
            toolCalls: [{ name: 'readFile', arguments: { path: 'src/mod0.ts', startLine } }],
          }
        }
        // Assess only the entry with the marker; the rest need more context.
        const reply = script()(req)
        if (typeof reply !== 'object' || !('content' in reply)) {
          return reply
        }
        const { paths, marker } = inventoryOf(userText(req))
        const { files } = statuses(paths.length, marker ? [1] : [])
        // A repeated key wins in JSON.parse, overriding the default full assessment.
        return { content: reply.content.replace(/\}$/, `,"files":${JSON.stringify(files)}}`) }
      }),
      {
        base: { 'README.md': 'x\n' },
        changes: [
          Object.fromEntries(
            Array.from({ length: 30 }, (_, i) => [
              `src/mod${i}.ts`,
              i === 2
                ? moduleFile(i).replace(`value_${i}_20 = 20`, `value_${i}_20 = ${MARKER}`)
                : moduleFile(i),
            ]),
          ),
        ],
      },
      SMALL,
    )
    const result = await runEffect(reviewWith(input, { budget }))
    const d = result.diagnostics!
    expect(provider.requests.length).toBeLessThanOrEqual(budget.maxRequests)
    expect(result.usage.toolCalls).toBeLessThanOrEqual(budget.maxToolCalls)
    // More than the initial 65% investigation share, but the candidate is still verified.
    expect(d.stages.investigation.requests).toBeGreaterThan(Math.floor(0.65 * budget.maxRequests))
    expect(d.stages.investigation.requests).toBeLessThanOrEqual(
      Math.floor(0.85 * budget.maxRequests),
    )
    expect(d.stops.filter((s) => s.stage === 'verification')).toEqual([])
    expect(result.findings.map((f) => f.path)).toEqual(['src/mod2.ts'])
    // Every part was reached, but coverage stays honest: only assessed entries count.
    const coverage = result.coverage!
    // A part may answer again after rounds past its plan, so count conversations, not answers.
    const answered = new Set(
      provider.requests.filter((r) => kindOf(r) === 'part' && r.response_format).map(userText),
    )
    expect(answered.size).toBe(coverage.groupsPlanned)
    expect(coverage.groupsCompleted).toBeLessThan(coverage.groupsPlanned)
    expect(coverage.reviewedLines).toBeLessThan(coverage.changedLines)
    expect(result.complete).toBe(false)
  })

  it('never lets a group that reads past its share keep a later group from starting', async () => {
    // The first group keeps finding new code, then reports a batch of candidates only in its
    // final answer, repeated across answers. Every later group must still start.
    let reads = 0
    const { provider, input } = await setup(
      script((req, kind) => {
        if (kind !== 'part' || !greedy(req)) {
          return undefined
        }
        if (!req.response_format) {
          return {
            toolCalls: [
              {
                name: 'readFile',
                arguments: { path: 'src/mod0.ts', startLine: 1 + (reads++ % 25) },
              },
            ],
          }
        }
        const reply = script()(req)
        if (typeof reply !== 'object' || !('content' in reply)) {
          return reply
        }
        const candidates = Array.from({ length: 6 }, (_, i) => ({
          path: 'src/mod0.ts',
          line: i + 2,
          title: `Value ${i} is wrong`,
          severity: 'minor',
          trigger: 'Any call.',
          consequence: 'Wrong value.',
          explanation: 'It changed.',
          evidence: [`src/mod0.ts:${i + 2} changes the value`],
          suggestion: null,
        }))
        return {
          content: reply.content.replace(
            /"candidates":\[[^\]]*\]/,
            `"candidates":${JSON.stringify(candidates)}`,
          ),
        }
      }),
      twelve(),
      SMALL,
    )
    const budget = { maxRequests: 30, maxToolCalls: 60, maxVerifications: 10 }
    const result = await runEffect(reviewWith(input, { budget }))
    expect(provider.requests.length).toBeLessThanOrEqual(budget.maxRequests)
    expect(reads).toBeGreaterThan(2)
    expect(result.skipped.map((s) => s.reason)).not.toContainEqual(
      expect.stringContaining('exhausted before review started'),
    )
  })

  it('cancels a multi-part review in flight', async () => {
    let parts = 0
    const { provider, input } = await setup(
      script((req, kind) => {
        if (kind === 'part' && !req.response_format && ++parts === 2) {
          return 'hang'
        }
        return undefined
      }),
      twelve(),
      SMALL,
    )
    const controller = new AbortController()
    const promise = runEffect(reviewWith(input), controller.signal)
    while (provider.aborted === 0 && parts < 2) {
      await sleep(10)
    }
    controller.abort()
    await expect(promise).rejects.toBeDefined()
    await sleep(50)
    expect(provider.aborted).toBe(1)
  })
})

/** 320 new files, ~1.55 MB of unified diff and ~33k diff rows: the shape of a reported failure. */
const wide = () => ({
  base: { 'README.md': 'x\n' },
  changes: [
    Object.fromEntries(
      Array.from({ length: 320 }, (_, i) => [
        `src/area${i % 8}/service_${String(i).padStart(3, '0')}.ts`,
        Array.from(
          { length: 97 },
          (_, j) =>
            `export const s${j} = { key: 'id_${i}_${j}', on: ${i === 5 && j === 40 ? MARKER : 0} }`,
        ).join('\n') + '\n',
      ]),
    ),
  ],
})
const WIDE_LINES = 320 * 97
const MILLION = { contextWindowTokens: 1_000_000 }

/** Report `bytesPerToken` input tokens for each serialized request byte; collect lines sent. */
const usageScript = (bytesPerToken: number | undefined, seen: Set<string>) =>
  script((req, kind) => {
    if (kind === 'part' && !req.response_format) {
      for (const match of userText(req).matchAll(/key: '(id_\d+_\d+)'/g)) {
        seen.add(match[1])
      }
    }
    if (bytesPerToken === undefined) {
      return undefined
    }
    const base = script()(req)
    return typeof base === 'object' && 'content' in base
      ? {
          ...base,
          usage: {
            prompt_tokens: Math.ceil(JSON.stringify(req.messages).length / bytesPerToken),
            completion_tokens: 20,
          },
        }
      : undefined
  })

const fixedPass = {
  budget: { maxTokens: 600_000, maxRequests: 60, maxToolCalls: 80, wallSeconds: 600 },
}

describe('large windows under a fixed 600k token budget', () => {
  // Large real reviews often do one batch of reads, not a text-only answer. Charge
  // the full history on every request and count only entries reported as checked.
  it.each(['all', 'some', 'none', 'invalid'])(
    'finishes a planned read + assessment without crediting unchecked files (%s)',
    async (mode) => {
      const checked = new Set<string>()
      let assessments = 0
      const { provider, input } = await setup(
        script((req, kind) => {
          if (kind !== 'part') {
            return undefined
          }
          const { paths } = inventoryOf(userText(req))
          const usage = {
            prompt_tokens: Math.ceil(Buffer.byteLength(JSON.stringify(req.messages)) / 3),
            completion_tokens: 1500,
          }
          if (!req.response_format) {
            return {
              toolCalls: [
                { name: 'readFile', arguments: { path: paths[0], startLine: 1, endLine: 3 } },
              ],
              usage,
            }
          }
          const ids = paths.map((_, i) => i + 1)
          const reviewedFiles =
            mode === 'all'
              ? ids
              : mode === 'some'
                ? [1]
                : mode === 'none'
                  ? []
                  : [1, 1, paths.length + 1]
          if (isAssessment(req.response_format)) {
            expect(req.messages.some((m) => m.role === 'tool')).toBe(true)
            assessments++
            if (mode === 'all' || mode === 'some') {
              for (const id of reviewedFiles) {
                checked.add(paths[id - 1])
              }
            }
          }
          return {
            content: JSON.stringify({
              summary: 'A summary is not coverage.',
              walkthrough: [],
              candidates: [],
              files:
                mode === 'invalid'
                  ? reviewedFiles.map((id) => ({ id, status: 'checked' }))
                  : statuses(paths.length, reviewedFiles).files,
            }),
            usage,
          }
        }),
        wide(),
        MILLION,
      )
      const result = await runEffect(reviewWith(input, fixedPass))
      const coverage = result.coverage!
      expect(coverage.reviewedLines).toBe(checked.size * 97)
      expect(coverage.filesCompleted).toBe(checked.size)
      expect(result.complete).toBe(false)
      expect(hasCompleteCoverage(result)).toBe(false)
      expect(assessments).toBeGreaterThan(0)
      if (mode === 'all' || mode === 'some') {
        expect(coverage.reviewedLines).toBeGreaterThan(0)
      }
      if (mode === 'all') {
        expect(coverage.groupsCompleted).toBeGreaterThan(0)
      } else {
        expect(coverage.groupsCompleted).toBe(0)
      }
      expect(result.usage.inputTokens! + result.usage.outputTokens!).toBeLessThanOrEqual(600_000)
      expect(provider.requests.length).toBeLessThanOrEqual(60)
    },
    60_000,
  )

  it('sizes parts by the token share, not the 1M window, and reviews every line', async () => {
    const seen = new Set<string>()
    let diffBytes = 0
    const { provider, input } = await setup(usageScript(undefined, seen), wide(), MILLION)
    const result = await runEffect(
      reviewWith(
        { ...input, onContext: ({ diff }) => (diffBytes = Buffer.byteLength(diff)) },
        fixedPass,
      ),
    )
    expect(diffBytes).toBeGreaterThan(1_500_000)
    expect(result.complete).toBe(true)
    expect(hasCompleteCoverage(result)).toBe(true)
    const coverage = result.coverage!
    expect(coverage.groupsPlanned).toBeGreaterThan(1)
    expect(coverage.reviewedLines).toBe(WIDE_LINES)
    expect(seen.size).toBe(WIDE_LINES)
    // A part's smallest run (two requests) stays within a third of the 390k investigation tokens.
    for (const req of provider.requests.filter((r) => kindOf(r) === 'part')) {
      expect(JSON.stringify(req.messages).length / 3).toBeLessThan(65_000)
    }
    expect(provider.requests.length).toBeLessThanOrEqual(60)
    expect(result.findings.map((f) => [f.path, f.line])).toEqual([['src/area5/service_005.ts', 41]])
  }, 60_000)

  it('reviews what the reported usage allows and stays explicitly incomplete', async () => {
    const seen = new Set<string>()
    const progress: Array<Progress> = []
    const { provider, input } = await setup(usageScript(3, seen), wide(), MILLION)
    const result = await runEffect(
      reviewWith({ ...input, onProgress: (p) => progress.push(p) }, fixedPass),
    )
    const coverage = result.coverage!
    expect(result.complete).toBe(false)
    expect(hasCompleteCoverage(result)).toBe(false)
    expect(progress.at(-1)?.phase).toBe('incomplete')
    expect(coverage.groupsCompleted).toBeGreaterThan(0)
    expect(coverage.reviewedLines).toBeGreaterThan(0)
    expect(coverage.reviewedLines).toBeLessThan(WIDE_LINES)
    // Lines counted as reviewed reached a successful investigation request.
    expect(seen.size).toBeGreaterThanOrEqual(coverage.reviewedLines)
    expect(result.diagnostics?.stages.synthesis.requests).toBe(0)
    expect(result.summary).toMatch(
      /This review is incomplete\. .*token budget exhausted before review started/,
    )
    expect(result.usage.inputTokens! + result.usage.outputTokens!).toBeLessThanOrEqual(600_000)
    expect(provider.requests.length).toBeLessThanOrEqual(60)
  }, 60_000)

  it('re-splits a part that calibrated usage made unaffordable, within bounds', async () => {
    const seen = new Set<string>()
    const progress: Array<Progress> = []
    const { provider, input } = await setup(usageScript(1.5, seen), wide(), MILLION)
    const result = await runEffect(
      reviewWith({ ...input, onProgress: (p) => progress.push(p) }, fixedPass),
    )
    const coverage = result.coverage!
    const initial = progress.find((p) => p.phase === 'investigating' && p.total !== undefined)
    expect(coverage.groupsPlanned).toBeGreaterThan(initial!.total!)
    expect(progress.some((p) => p.message.includes('remaining token budget'))).toBe(true)
    expect(result.complete).toBe(false)
    expect(hasCompleteCoverage(result)).toBe(false)
    expect(coverage.reviewedLines).toBeGreaterThan(0)
    expect(seen.size).toBeGreaterThanOrEqual(coverage.reviewedLines)
    // The plan grew by the bounded re-split; nothing was replayed.
    const finals = provider.requests.filter((r) => kindOf(r) === 'part' && r.response_format)
    expect(finals.length).toBeLessThanOrEqual(coverage.groupsPlanned)
    expect(provider.requests.length).toBeLessThanOrEqual(60)
  }, 60_000)

  it('fits separate directory guidance on a small window without dropping either policy', async () => {
    const { provider, input } = await setup(
      script(),
      {
        base: {
          'a/AGENTS.md': 'A_SCOPE ' + 'a'.repeat(5400),
          'b/AGENTS.md': 'B_SCOPE ' + 'b'.repeat(5400),
        },
        changes: [{ 'a/a.ts': 'export const a=1\n', 'b/b.ts': 'export const b=2\n' }],
      },
      { contextWindowTokens: 8192 },
    )
    const result = await runEffect(reviewWith(input))
    expect(result.complete).toBe(true)
    const parts = provider.requests
      .filter((r) => kindOf(r) === 'part' && !r.response_format)
      .map(userText)
    expect(parts.some((t) => t.includes('A_SCOPE') && !t.includes('B_SCOPE'))).toBe(true)
    expect(parts.some((t) => t.includes('B_SCOPE') && !t.includes('A_SCOPE'))).toBe(true)
  })

  it('keeps the planned parts for an 8k window', async () => {
    const { input } = await setup(script(), twelve(), SMALL)
    const result = await runEffect(reviewWith(input))
    expect(result.complete).toBe(true)
    expect(result.coverage!.groupsPlanned).toBeGreaterThan(1)
    expect(result.coverage!.contextWindowTokens).toBe(8192)
  })

  it('says how to proceed when the token budget cannot pay for any part', async () => {
    const { provider, input } = await setup(script(), twelve(), SMALL)
    await expect(runEffect(reviewWith(input, { budget: { maxTokens: 12_000 } }))).rejects.toThrow(
      /token budget is too small to start.*Raise the token budget/,
    )
    expect(provider.requests).toHaveLength(0)
  })
})
