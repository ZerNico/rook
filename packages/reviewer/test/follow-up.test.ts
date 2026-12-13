import { afterEach, describe, expect, it } from 'vitest'
import { reviewWith, runEffect } from '../src/index'
import type { ReviewCheckpoint } from '../src/index'
import { prepare } from '../src/snapshot'
import { git, makeRepo, planned, startScriptedProvider, textOf } from './helpers'

const dispose: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of dispose.splice(0).reverse()) {
    await fn()
  }
})

function branch() {
  const repo = makeRepo({
    base: { 'README.md': 'start\n' },
    changes: [
      { 'a.ts': 'const fromFirstCommit = true\n', 'z.ts': 'export const x = null\n' },
      {
        'b.ts': 'const second = true\n',
        'z.ts': 'export const x = 1\n',
        'private.ts': 'ignored\n',
      },
    ],
    mainAfter: { 'README.md': 'base moves\n' },
  })
  dispose.push(repo.cleanup)
  const input = {
    cwd: repo.dir,
    head: 'feature',
    base: 'main',
    automatic: true,
    baseline: {
      head: git(repo.dir, 'rev-parse', 'feature~1'),
      findingPaths: ['z.ts', 'private.ts', 'gone.ts'],
    },
  }
  return input
}

const pathFilters = ['!private.ts']

describe('reviews after a push', () => {
  it('rechecks earlier finding paths first without treating earlier work as coverage or evidence', async () => {
    const input = branch()
    const provider = await startScriptedProvider(planned({}))
    dispose.push(() => provider.close())
    const model = { baseUrl: provider.baseUrl, model: 'fixture' }
    const review = await runEffect(reviewWith({ ...input, model }, { pathFilters }))
    const prompt = provider.requests[0].messages.map(textOf).join('\n')
    expect(prompt).toContain('"z.ts" (earlier finding; recheck)')
    expect(prompt).toContain('fromFirstCommit')
    expect(prompt).not.toContain('"private.ts" (earlier finding')
    expect(prompt).not.toContain('gone.ts')
    expect(review.coverage).toMatchObject({ filesPlanned: 3, filesCompleted: 3 })
    const start = provider.requests.length
    await runEffect(reviewWith({ ...input, model, automatic: false }, { pathFilters }))
    expect(provider.requests[start].messages.map(textOf).join('\n')).not.toContain(
      'Follow-up review:',
    )
  })
  it('does not renumber the manifest when prioritizing work beyond the file limit', async () => {
    const input = branch()
    const provider = await startScriptedProvider(planned({}))
    dispose.push(() => provider.close())
    const model = { baseUrl: provider.baseUrl, model: 'fixture' }
    const cursors: Array<ReviewCheckpoint> = []
    const first = await runEffect(
      reviewWith(
        { ...input, model },
        { pathFilters, budget: { maxFiles: 1 }, onCheckpoint: (c) => cursors.push(c) },
      ),
    )
    expect(first.complete).toBe(false)
    expect(cursors[0].files).toEqual([[2, -1]])
    expect(provider.requests[0].messages.map(textOf).join('\n')).toContain('export const x = 1')
    const start = provider.requests.length
    const second = await runEffect(
      reviewWith(
        { ...input, model, automatic: false },
        { pathFilters, resume: cursors[0], onCheckpoint: (c) => cursors.push(c) },
      ),
    )
    expect(provider.requests[start].messages.map(textOf).join('\n')).not.toContain(
      'export const x = 1',
    )
    expect(second.complete).toBe(true)
    expect(cursors[1].completedFiles).toBe(3)
  })
  it('falls back to the full change for a missing object, divergent history, or invalid previous ref', async () => {
    const input = branch()
    for (const head of [
      'f'.repeat(40),
      git(input.cwd, 'rev-parse', 'main'),
      'feature~1',
      '--invalid',
    ]) {
      const snap = await runEffect(
        prepare({ ...input, baseline: { head, findingPaths: ['z.ts'] }, pathFilters }),
      )
      expect(snap.followUp).toBeUndefined()
      expect(snap.files.map((f) => f.path)).toEqual(['a.ts', 'b.ts', 'z.ts'])
    }
  })
})
