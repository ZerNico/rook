import { afterEach, describe, expect, it } from 'vitest'
import { hasCompleteCoverage } from '@rook/core'
import { reviewWith, runEffect } from '../src/index'
import type { Baseline, ReviewCheckpoint, ReviewMemory } from '../src/index'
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
    address?: string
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
  const provider = await startScriptedProvider((req, i) => {
    if (req.messages.map(textOf).join('\n').includes('independently verify fixes')) {
      return {
        content: JSON.stringify({
          addressed: options.address
            ? [{ id: 0, line: 1, quote: options.address, reason: 'Handled missing names.' }]
            : [],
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
    over: Partial<typeof input & { baseline: Baseline }> = {},
    pathFilters?: Array<string>,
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
        { pathFilters, onCheckpoint: (c) => cursors.push(c) },
      ),
    )
    return {
      value,
      diff,
      checkpoint: cursors.at(-1),
      prompt: provider.requests[start].messages.map(textOf).join('\n'),
    }
  }
  return { run, baseline, memories, provider }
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
    [undefined, 'unconfirmed'],
  ] as const)(
    'checks a proposed resolution against exact current code (%s)',
    async (address, status) => {
      const { run } = await pair(push, { issue: true, address })
      const { value } = await run()
      expect(value.findings).toEqual([])
      expect(value.followUp?.findings).toMatchObject([{ path: 'src/store.ts', status }])
      expect(value.diagnostics?.stages.verification.requests).toBe(1)
    },
  )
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
