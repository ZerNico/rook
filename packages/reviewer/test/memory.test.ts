import { afterEach, describe, expect, it } from 'vitest'
import { hasCompleteCoverage } from '@rook/core'
import { reviewWith, runEffect } from '../src/index'
import type {
  AddressedProofs,
  Baseline,
  ReviewCheckpoint,
  ReviewInput,
  ReviewMemory,
} from '../src/index'
import { candidate, git, makeRepo, planned, startScriptedProvider, textOf } from './helpers'

const dispose: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of dispose.splice(0).reverse()) {
    await cleanup()
  }
})

async function pair(
  second: Record<string, string | null>,
  options: {
    issue?: boolean
    /** Answer to the recheck of the earlier finding. */
    recheck?: { status: string; line: number; quote: string; reason: string; path?: string }
    /** Read the file with a tool before answering the recheck. */
    readFirst?: boolean
    /** The provider rejects a turn before it can consume the readFile output. */
    refuseRead?: 'once' | 'reread'
    repeat?: boolean
  } = {},
) {
  const repo = makeRepo({
    base: { 'README.md': 'start\n' },
    changes: [
      {
        'src/ui.ts': "import { read } from './reader'\nexport const message = read()\n",
        'src/reader.ts':
          "import { getName } from './store'\nexport const read = () => getName().toUpperCase()\n",
        'src/store.ts': 'export const getName = () => null\n',
        'src/other.ts': 'export const OMIT_UNRELATED = 1\n',
      },
      second,
    ],
  })
  dispose.push(repo.cleanup)
  const firstHead = git(repo.dir, 'rev-parse', 'feature~1')
  const finding = candidate({
    title: 'No name returned',
    path: 'src/store.ts',
    line: 1,
    evidence: ['src/store.ts:1 returns null', 'src/reader.ts:2 uses name'],
  })
  const initial = planned({
    final: {
      summary: 'Introduces lookup and independent display changes.',
      walkthrough: [
        { path: 'src/other.ts', description: 'Display a badge.' },
        { path: 'src/store.ts', description: 'Old lookup behavior.' },
      ],
      candidates: options.issue ? [finding] : [],
    },
  })
  const next = planned({
    final: {
      summary: 'Updates lookup fallback.',
      walkthrough: [{ path: 'src/store.ts', description: 'Updated fallback.' }],
      candidates: options.repeat ? [finding] : [],
    },
  })
  let first = true
  const rechecks: Array<string> = []
  const provider = await startScriptedProvider((req, i) => {
    const system = textOf(req.messages.find((m) => m.role === 'system') ?? { role: 'system' })
    if (system.includes('You recheck one finding')) {
      const tools = req.messages.filter((m) => m.role === 'assistant' && m.tool_calls).length
      rechecks.push(req.messages.map(textOf).join('\n'))
      if (
        options.refuseRead &&
        rechecks.length === 2 &&
        req.messages.some((m) => m.role === 'tool' && textOf(m).includes(updated))
      ) {
        return {
          status: 400,
          body: {
            error: { code: 'context_length_exceeded', message: 'Maximum context length exceeded' },
          },
        }
      }
      if (
        !req.response_format &&
        options.readFirst &&
        (tools === 0 || (options.refuseRead === 'reread' && tools === 1))
      ) {
        return { toolCalls: [{ name: 'readFile', arguments: { path: 'src/store.ts' } }] }
      }
      return {
        content: JSON.stringify({
          path: 'src/store.ts',
          ...(options.recheck ?? {
            status: 'unknown',
            line: 0,
            quote: '',
            reason: 'The evidence was inconclusive.',
          }),
        }),
      }
    }
    return (first ? initial : next)(req, i)
  })
  dispose.push(() => provider.close())
  const input = {
    cwd: repo.dir,
    base: 'main',
    head: 'feature',
    automatic: true,
    model: { baseUrl: provider.baseUrl, model: 'fixture' },
  }
  const memories: Array<ReviewMemory> = []
  const result = await runEffect(
    reviewWith({ ...input, head: firstHead, onMemory: (m) => memories.push(m) }),
  )
  expect(result.complete).toBe(true)
  expect(memories).toHaveLength(1)
  const old = memories[0]
  expect(JSON.stringify(old)).not.toContain('OMIT_UNRELATED')
  first = false
  const start = provider.requests.length
  const baseline: Baseline = {
    head: firstHead,
    previousId: 'prior',
    memory: structuredClone(old),
    findingPaths: result.findings.map((f) => f.path),
    issues: result.findings,
    walkthrough: result.walkthrough,
  }
  const cursors: Array<ReviewCheckpoint> = []
  let diff = ''
  const run = async (
    over: Partial<typeof input & { baseline: Baseline; onProofs: ReviewInput['onProofs'] }> = {},
    pathFilters?: Array<string>,
    budget?: { maxVerifications: number },
  ) => {
    const value = await runEffect(
      reviewWith(
        {
          ...input,
          baseline,
          ...over,
          onMemory: (m) => memories.push(m),
          onContext: (c) => {
            diff = c.diff
          },
        },
        { pathFilters, onCheckpoint: (c) => cursors.push(c), ...(budget ? { budget } : null) },
      ),
    )
    return {
      value,
      diff,
      checkpoint: cursors.at(-1),
      prompt: provider.requests[start].messages.map(textOf).join('\n'),
    }
  }
  return { run, baseline, memories, provider, rechecks }
}
const updated = "export const getName = () => 'guest'"
const push = { 'src/store.ts': updated + '\n' }

describe('review memory', () => {
  it('invalidates transitive consumers while retaining coverage, diff and walkthrough of an independent module', async () => {
    const { run, memories } = await pair(push)
    const { value, diff, checkpoint, prompt } = await run()
    expect(value.followUp).toMatchObject({
      previousId: 'prior',
      changedFiles: 1,
      impactedFiles: 2,
      reusedFiles: 1,
    })
    expect(value.changeMap).toMatchObject({
      files: 4,
      links: 2,
      areas: [{ path: 'src', files: 4 }],
    })
    expect(value.changeMap?.contracts).toContain('src/store.ts')
    expect(prompt).not.toContain('OMIT_UNRELATED')
    expect(prompt).toContain('export const message')
    expect(prompt).toContain('getName().toUpperCase')
    expect(diff).toContain('OMIT_UNRELATED')
    expect(value.summary).toContain('Display a badge.')
    expect(value.summary).not.toContain('Old lookup behavior.')
    expect(value.walkthrough).toEqual([
      { path: 'src/other.ts', description: 'Display a badge.' },
      { path: 'src/store.ts', description: 'Updated fallback.' },
    ])
    expect(value.coverage).toMatchObject({
      filesPlanned: 4,
      filesCompleted: 4,
      changedLines: 6,
      reviewedLines: 6,
      // Carried forward from the earlier review, not checked by this run.
      reusedLines: 1,
    })
    expect(hasCompleteCoverage(value)).toBe(true)
    expect(checkpoint).toMatchObject({ completedFiles: 4, reviewedLines: 6, canContinue: false })
    expect(memories).toHaveLength(2)
  })
  it('invalidates former dependencies too when a previously used import is removed', async () => {
    const { run } = await pair({ 'src/reader.ts': "export const read = () => 'default'\n" })
    const { value, prompt } = await run()
    expect(value.followUp?.reusedFiles).toBe(1)
    expect(prompt).toContain('getName = () => null')
    expect(prompt).toContain('export const message')
  })
  it.each(['policy', 'endpoint', 'missing', 'other head', 'invalid graph'])(
    'falls back to fresh investigation for %s',
    async (mode) => {
      const { run, baseline } = await pair(push)
      const memory = baseline.memory!
      if (mode === 'missing') {
        delete baseline.memory
      }
      if (mode === 'other head') {
        memory.head = '0'.repeat(40)
      }
      if (mode === 'invalid graph') {
        memory.links = [[4000, 0]]
      }
      if (mode === 'endpoint') {
        memory.scope = 'old'
      }
      const { value, prompt } = await run(
        { baseline },
        mode === 'policy' ? ['!not-in-scope.ts'] : undefined,
      )
      expect(value.followUp?.reusedFiles ?? 0).toBe(0)
      expect(prompt).toContain('OMIT_UNRELATED')
    },
  )
  it('does not silently treat unsupported dependency graphs as complete graphs', async () => {
    const { run } = await pair({ 'options.json': '{}\n' })
    const { value, prompt } = await run()
    expect(value.followUp?.reusedFiles).toBe(0)
    expect(prompt).toContain('OMIT_UNRELATED')
  })
  it.each([
    [updated, 'addressed'],
    ['invented', 'unconfirmed'],
  ] as const)(
    'checks a proposed resolution against exact current code (%s)',
    async (quote, status) => {
      const { run } = await pair(push, {
        issue: true,
        recheck: { status: 'addressed', line: 1, quote, reason: 'Handled missing names.' },
      })
      const { value } = await run()
      expect(value.findings).toEqual([])
      expect(value.followUp?.findings).toMatchObject([{ path: 'src/store.ts', status }])
      if (status === 'unconfirmed') {
        expect(value.followUp?.findings[0]?.reason).toBe(
          'The recheck pointed at code that isn’t in the current file.',
        )
      }
      expect(value.diagnostics?.stages.verification.requests).toBe(1)
    },
  )
  it('reads the file and confirms a fix that landed away from the original line', async () => {
    const fixed = 'export const getName = () => lookup() ?? fallbackName'
    const { run, rechecks } = await pair(
      {
        'src/store.ts': [
          '// Names come from the directory. Keep this file small.',
          'const fallbackName = "guest"',
          'const lookup = (): string | null => null',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          fixed,
          '',
        ].join('\n'),
      },
      {
        issue: true,
        readFirst: true,
        recheck: { status: 'addressed', line: 16, quote: fixed, reason: 'Falls back to a name.' },
      },
    )
    const { value } = await run()
    expect(value.followUp?.findings).toMatchObject([{ path: 'src/store.ts', status: 'addressed' }])
    expect(value.followUp?.findings[0]?.reason).toBeUndefined()
    // The verifier saw the whole earlier finding and this file's changes since that review.
    const first = rechecks[0] ?? ''
    expect(first).toContain('No name returned')
    expect(first).toContain('scripted confirmed')
    expect(first).not.toContain('Caller dereferences the result.')
    expect(first).toContain('src/store.ts:1 returns null')
    expect(first).toContain(`+${fixed}`)
    // It read the current file through the read-only tool before answering.
    expect(rechecks.at(-1)).toContain(fixed)
    expect(value.diagnostics?.stages.verification.toolCalls).toBeGreaterThanOrEqual(1)
  })
  it.each(['once', 'reread'] as const)(
    'only proves a fix with a read that survived a context retry: %s',
    async (refuseRead) => {
      const { run, rechecks } = await pair(
        { 'src/store.ts': `${updated}\n${'// padding\n'.repeat(30)}` },
        {
          issue: true,
          readFirst: true,
          refuseRead,
          recheck: {
            status: 'addressed',
            line: 1,
            quote: updated,
            reason: 'Falls back to a name.',
          },
        },
      )
      const proofs: Array<AddressedProofs> = []
      const { value } = await run({ onProofs: (p) => proofs.push(p) })
      expect(rechecks.at(-1)).toContain('output omitted')
      // The change itself supplies a verbatim quote, but it does not prove a tool read.
      expect(value.followUp?.findings).toMatchObject([{ status: 'addressed' }])
      expect(proofs).toHaveLength(refuseRead === 'reread' ? 1 : 0)
    },
  )

  it('does not use a clipped line as a proof even if the full quote was in the patch', async () => {
    const line = `${updated} // ${'x'.repeat(460)}`
    const { run } = await pair(
      { 'src/store.ts': line + '\n' },
      {
        issue: true,
        readFirst: true,
        recheck: { status: 'addressed', line: 1, quote: line, reason: 'Falls back to a name.' },
      },
    )
    const proofs: Array<AddressedProofs> = []
    const { value } = await run({ onProofs: (p) => proofs.push(p) })
    expect(value.followUp?.findings).toMatchObject([{ status: 'addressed' }])
    expect(proofs).toEqual([])
  })

  it('proves a fix only when the recheck read the cited line itself', async () => {
    const fixed = 'export const getName = () => lookup() ?? fallbackName'
    const file = [
      'const fallbackName = "guest"',
      'const lookup = (): string | null => null',
      fixed,
      '',
    ]
    const proofsOf = async (readFirst: boolean) => {
      const { run } = await pair(
        { 'src/store.ts': file.join('\n') },
        {
          issue: true,
          readFirst,
          recheck: { status: 'addressed', line: 3, quote: fixed, reason: 'Falls back to a name.' },
        },
      )
      const proofs: Array<AddressedProofs> = []
      const { value } = await run({ onProofs: (p) => proofs.push(p) })
      expect(value.followUp?.findings).toMatchObject([{ status: 'addressed' }])
      return proofs
    }
    const [proof] = await proofsOf(true)
    expect(proof).toMatchObject({
      previousId: 'prior',
      findings: [
        {
          index: 0,
          path: 'src/store.ts',
          // The line the earlier review reported, not where the fix was found.
          line: 1,
          title: 'No name returned',
          verifiedPath: 'src/store.ts',
          verifiedLine: 3,
        },
      ],
    })
    expect(proof.head).toMatch(/^[0-9a-f]{40}$/)
    // A correct quote it never read is still addressed in the workspace, but proves nothing.
    expect(await proofsOf(false)).toEqual([])
  })
  it('rechecks the actual failure for each issue sharing a title and anchor', async () => {
    const { run, baseline, rechecks } = await pair(push, { issue: true })
    const issue = baseline.issues![0]
    const expired = { ...issue, failureScenario: 'Expired cache returns no name.' }
    const { value } = await run({ baseline: { ...baseline, issues: [issue, expired] } })
    expect(value.followUp?.findings).toHaveLength(2)
    expect(rechecks[0]).toContain('Unknown id.')
    expect(rechecks[1]).toContain(expired.failureScenario)
    expect(rechecks[1]).not.toContain('Unknown id.')
  })

  it('matches a repeated failure to its own earlier record before rechecking a sibling', async () => {
    const { run, baseline, rechecks } = await pair(push, { issue: true, repeat: true })
    const issue = baseline.issues![0]
    const expired = { ...issue, failureScenario: 'Expired cache returns no name.' }
    const { value } = await run({ baseline: { ...baseline, issues: [expired, issue] } })
    expect(value.followUp?.findings).toMatchObject([
      { status: 'still-present' },
      { status: 'unconfirmed', failureScenario: expired.failureScenario },
    ])
    expect(rechecks[0]).toContain(expired.failureScenario)
  })

  it('reports a finding the recheck shows is still there', async () => {
    const broken = 'export const getName = () => null // renamed nothing'
    const { run } = await pair(
      { 'src/store.ts': `${broken}\n` },
      {
        issue: true,
        recheck: { status: 'still-present', line: 1, quote: broken, reason: 'Still returns null.' },
      },
    )
    const { value } = await run()
    expect(value.followUp?.findings).toMatchObject([
      { path: 'src/store.ts', status: 'still-present', line: 1 },
    ])
  })
  it('keeps an inconclusive recheck unconfirmed with its reason', async () => {
    const { run } = await pair(push, { issue: true })
    const { value } = await run()
    expect(value.followUp?.findings).toMatchObject([
      { status: 'unconfirmed', reason: 'The evidence was inconclusive.' },
    ])
  })
  it('records why no recheck ran when no budget was left', async () => {
    const { run, rechecks } = await pair(push, { issue: true })
    const { value } = await run({}, undefined, { maxVerifications: 0 })
    expect(rechecks).toEqual([])
    expect(value.followUp?.findings).toMatchObject([
      { status: 'unconfirmed', reason: 'Rook ran out of review budget before rechecking it.' },
    ])
  })
  it('distinguishes a vanished anchor from a verified fix', async () => {
    const { run } = await pair({ 'src/store.ts': null }, { issue: true })
    const { value } = await run()
    expect(value.followUp?.findings).toMatchObject([{ status: 'outdated' }])
  })
  it.each([true, false])(
    'matches a newly verified finding against earlier verified findings (%s)',
    async (issue) => {
      const { run } = await pair(
        { 'src/store.ts': 'export const getName = () => null // still broken\n' },
        { issue, repeat: true },
      )
      const { value } = await run()
      expect(value.findings).toHaveLength(1)
      expect(value.followUp?.findings).toMatchObject([{ status: issue ? 'still-present' : 'new' }])
    },
  )
})
