import { reporting } from '../../../evals/scripted-provider'
import { afterEach, describe, expect, it } from 'vitest'
import { hasCompleteCoverage } from '@rook/core'
import type { Progress } from '@rook/core'
import type { Script } from '../../../evals/scripted-provider'
import { reviewWith, runEffect } from '../src/index'
import type { ReviewCheckpoint, ReviewOptions } from '../src/index'
import { makeRepo, planned, startScriptedProvider, statuses, textOf, candidate } from './helpers'

const dispose: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of dispose.splice(0).reverse()) {
    await cleanup()
  }
})

/** Checked entries as given, even repeated, and every other entry up to `total` still open. */
const assessed = (checked: Array<number>, total = checked.length) => ({
  review: {
    summary: 'Reviewed',
    candidates: [],
    walkthrough: [],
    files: [
      ...checked.map((id) => ({ id, status: 'checked' })),
      ...Array.from({ length: total }, (_, i) => i + 1)
        .filter((id) => !checked.includes(id))
        .map((id) => ({ id, status: 'open', need: { kind: 'question', target: 'more' } })),
    ],
  },
})
const badTool = {
  toolCalls: [{ name: 'searchCode', arguments: '{"literal":"BROKEN_SECRET" no closing brace' }],
}
const sample = {
  'a.ts': 'const a = 1\n',
  'b.ts': 'const b = 2\n',
  'c.ts': 'const c = 3\n',
  'd.ts': 'const d = 4\n',
}
async function fixture(script: Script, files: Record<string, string> = sample) {
  const repo = makeRepo({ base: { 'README.md': 'start\n' }, changes: [files] })
  dispose.push(repo.cleanup)
  const provider = await startScriptedProvider(script)
  dispose.push(() => provider.close())
  const events: Array<Progress> = []
  const cursors: Array<ReviewCheckpoint> = []
  const run = (options: ReviewOptions = {}) =>
    runEffect(
      reviewWith(
        {
          cwd: repo.dir,
          head: 'feature',
          base: 'main',
          model: { model: 'stub', baseUrl: provider.baseUrl },
          onProgress: (p) => events.push(p),
        },
        { ...options, onCheckpoint: (c) => cursors.push(c) },
      ),
    )
  return { events, cursors, run, provider }
}

const prompt = (req: Parameters<Script>[0]) =>
  req.messages
    .filter((m) => m.role === 'user')
    .map(textOf)
    .join('\n')
const ids = (text: string) => [...text.matchAll(/^### File (\d+): /gm)].map(([, id]) => Number(id))

describe('focused recovery within a pass', () => {
  it.each(['tool', 'empty', 'schema'])(
    'rechecks lost entries in smaller conversations after %s errors',
    async (kind) => {
      const batches: Array<number> = []
      const { events, cursors, run, provider } = await fixture((req) => {
        const p = prompt(req)
        if (p.includes('## Focused follow-up')) {
          expect(p).not.toContain('BROKEN_SECRET')
          batches.push(ids(p).length)
          return assessed(ids(p))
        }
        if (kind === 'tool') {
          return badTool
        }
        return { content: reporting(req) ? (kind === 'empty' ? '' : 'not json') : 'done' }
      })
      const result = await run()
      expect(batches).toEqual([2, 2])
      expect(hasCompleteCoverage(result)).toBe(true)
      expect(result.coverage).toMatchObject({
        groupsPlanned: 1,
        groupsCompleted: 1,
        changedLines: 4,
        reviewedLines: 4,
        filesCompleted: 4,
      })
      expect(cursors.at(-1)).toMatchObject({
        completedFiles: 4,
        reviewedLines: 4,
        canContinue: false,
      })
      expect(result.skipped).toEqual([])
      expect(events.filter((p) => p.message.startsWith('Taking a second look '))).toHaveLength(2)
      expect(JSON.stringify(events)).not.toContain('BROKEN_SECRET')
      if (kind === 'tool') {
        expect(result.usage.inputTokens).toBeNull()
        expect(result.usage.reported?.missingRequests).toBe(1)
      } else {
        // Plain text instead of a finish is invalid, but its usage is known.
        expect(result.usage.inputTokens).toBe(provider.requests.length * 100)
      }
      expect(provider.requests.length).toBeLessThanOrEqual(5)
    },
  )

  it('only resends unchecked entries and verifies recovered findings before granting coverage', async () => {
    let resumed = false
    const first = planned({})
    const followUps: Array<string> = []
    const { cursors, run } = await fixture((req, i) => {
      const p = prompt(req)
      if (!resumed || p.includes('## Claim to verify')) {
        return first(req, i)
      }
      if (!p.includes('## Focused follow-up')) {
        return assessed([1, 3], ids(p).length)
      }
      followUps.push(p)
      return {
        review: {
          summary: 'Second look',
          walkthrough: [],
          ...statuses(ids(p).length, [1]),
          candidates: [candidate({ path: 'c.ts', line: 1, evidence: ['c.ts:1 new value'] })],
        },
      }
    })
    await run({ budget: { maxFiles: 1 } })
    resumed = true
    const result = await run({ resume: cursors[0] })
    expect(followUps).toHaveLength(1)
    expect(followUps[0]).toContain('### File 1: c.ts')
    expect(followUps[0]).not.toMatch(/const [abd] =/)
    expect(result.findings).toMatchObject([{ path: 'c.ts', line: 1 }])
    expect(result.diagnostics?.stages.verification.requests).toBeGreaterThan(0)
    expect(result.coverage).toMatchObject({ filesCompleted: 3, changedLines: 3, reviewedLines: 3 })
    expect(cursors.at(-1)).toMatchObject({ completedFiles: 4, reviewedLines: 4 })
  })

  it('does not requeue omitted entries indefinitely or certify an invalid recheck', async () => {
    let resumed = false
    const first = planned({})
    const { cursors, run, provider } = await fixture((req, i) =>
      !resumed
        ? first(req, i)
        : assessed(
            prompt(req).includes('## Focused follow-up') ? [1, 1] : [1],
            ids(prompt(req)).length,
          ),
    )
    await run({ budget: { maxFiles: 1 } })
    resumed = true
    const start = provider.requests.length
    const result = await run({ resume: cursors[0] })
    expect(provider.requests.length - start).toBe(2)
    expect(result.complete).toBe(false)
    expect(result.coverage).toMatchObject({ filesCompleted: 1, reviewedLines: 1 })
    expect(cursors.at(-1)).toMatchObject({ completedFiles: 2, reviewedLines: 2, canContinue: true })
  })

  it.each(['open', 'blocked'] as const)(
    'does not count an entry reopened as %s in a later valid assessment',
    async (status) => {
      const { run, cursors, provider } = await fixture((req, i) => {
        if (i === 0) {
          return { toolCalls: [{ name: 'readFile', arguments: { path: 'a.ts' } }] }
        }
        if (i === 1) {
          return assessed([1, 2, 3], 4)
        }
        if (prompt(req).includes('## Focused follow-up')) {
          return assessed([], ids(prompt(req)).length)
        }
        return {
          review: {
            summary: 'Checked the other files.',
            walkthrough: [],
            candidates: [],
            files: [
              { id: 1, status, reason: 'Needs another caller' },
              ...[2, 3, 4].map((id) => ({ id, status: 'checked' })),
            ],
          },
        }
      })
      const result = await run()
      expect(result.complete).toBe(false)
      expect(result.coverage).toMatchObject({
        filesCompleted: 3,
        reviewedLines: 3,
        changedLines: 4,
      })
      expect(result.skipped.map((f) => f.path)).toEqual(['a.ts'])
      expect(cursors.at(-1)).toMatchObject({ completedFiles: 3, canContinue: true })
      const retries = provider.requests.filter((req) =>
        prompt(req).includes('## Focused follow-up'),
      )
      expect(retries).toHaveLength(status === 'blocked' ? 0 : 1)
      if (retries.length) {
        expect(prompt(retries[0])).toContain('### File 1: a.ts')
      }
    },
  )

  it('preserves blocked entries and only retries the open file after an invalid extension', async () => {
    const verify = planned({})
    const claim = candidate({ path: 'c.ts', line: 1, evidence: ['c.ts:1 new value'] })
    const { run, provider } = await fixture((req, i) => {
      if (prompt(req).includes('## Claim to verify')) {
        return verify(req, i)
      }
      if (i === 0) {
        return { toolCalls: [{ name: 'readFile', arguments: { path: 'a.ts' } }] }
      }
      if (i === 1) {
        return {
          review: {
            summary: 'First look.',
            walkthrough: [],
            candidates: [],
            files: [
              { id: 1, status: 'checked', reason: null },
              { id: 2, status: 'blocked', reason: 'Missing dependency' },
              { id: 3, status: 'open', reason: null },
              { id: 4, status: 'checked', reason: null },
            ],
          },
        }
      }
      if (i === 2) {
        return {
          review: {
            ...assessed([1, 1, 3, 4]).review,
            summary: 'Invalid extension.',
            candidates: [claim],
          },
        }
      }
      return assessed(ids(prompt(req)))
    })
    const result = await run()
    expect(result.summary).not.toContain('Invalid extension.')
    expect(result.findings).toMatchObject([{ path: 'c.ts', line: 1 }])
    expect(
      provider.requests.filter((req) => !prompt(req).includes('## Claim to verify')),
    ).toHaveLength(4)
    expect(prompt(provider.requests[3])).toContain('### File 1: c.ts')
    expect(prompt(provider.requests[3])).not.toContain('const b =')
    expect(result.complete).toBe(false)
    expect(result.skipped.map((f) => f.path)).toEqual(['b.ts'])
    expect(result.coverage?.reviewedLines).toBe(3)
  })

  it('retains the last good assessment without resending the group after an interrupted extension', async () => {
    const { provider, run, cursors } = await fixture((_req, i) => {
      if (i === 0) {
        return { toolCalls: [{ name: 'readFile', arguments: { path: 'a.ts' } }] }
      }
      if (i === 1) {
        return assessed([1, 2, 3], 4)
      }
      return { status: 401, body: { error: { message: 'Access denied' } } }
    })
    const result = await run()
    expect(result.complete).toBe(false)
    expect(result.coverage?.reviewedLines).toBe(3)
    expect(cursors.at(-1)).toMatchObject({ completedFiles: 3, canContinue: true })
    expect(result.diagnostics?.stops).toContainEqual({ stage: 'investigation', code: 'provider' })
    expect(provider.requests).toHaveLength(3)
  })

  it('never retries auth or transport errors as malformed tool calls', async () => {
    const { provider, run } = await fixture(() => ({
      status: 401,
      body: { error: { message: 'Invalid parameters for tool' } },
    }))
    await expect(run()).rejects.toThrow()
    expect(provider.requests).toHaveLength(1)
  })

  it('does not start recovery when it would spend the verification allowance', async () => {
    const { provider, run } = await fixture(() => badTool)
    await expect(run({ budget: { maxRequests: 2 } })).rejects.toThrow()
    expect(provider.requests).toHaveLength(1)
  })
})
