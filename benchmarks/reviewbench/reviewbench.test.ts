import { afterEach, describe, expect, it } from 'vitest'
import { makeRepo } from '../../evals/repo'
import { startScriptedProvider, textOf } from '../../evals/scripted-provider'
import { select } from './selection'
import type { Entry } from './selection'
import frozen from './holdout.json' with { type: 'json' }
import { reviewOne } from './run'

const entry = (n: number, language = 'Go', lines = 50): Entry => ({
  nwo: `example/project${n}`,
  repo: `https://github.com/example/project${n}`,
  pr_number: n,
  base: '0'.repeat(40),
  head: n.toString(16).padStart(40, '0'),
  language,
  lines_added: lines,
  lines_removed: 0,
  files_changed: 2,
  repo_size_kb: 400,
  title: 'Adjust lookup',
  body: 'PR description',
})
const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) {
    await close()
  }
})

describe('blind input selection', () => {
  it('pins two sizes per language without a title, description or answer key', () => {
    const inputs = ['TypeScript', 'Python', 'Go', 'Rust'].flatMap((lang, i) => [
      entry(i * 2 + 1, lang),
      entry(i * 2 + 2, lang, 180),
    ])
    const extra = [
      entry(20),
      entry(21, 'Go', 29),
      entry(22, 'Go', 801),
      { ...entry(23), files_changed: 21 },
      { ...entry(24), repo_size_kb: 150_001 },
    ]
    const selected = select([...extra, ...inputs].reverse(), ['EXAMPLE/PROJECT20'])
    expect(selected.map((x) => x.entry)).toEqual(inputs)
    expect(frozen.map((x) => x.id)).toEqual(selected.map((x) => x.id))
    expect(new Set(frozen.map((x) => x.head)).size).toBe(8)
    for (const row of frozen) {
      expect(Object.keys(row).sort()).toEqual(['base', 'head', 'id'])
      expect(row.head).toMatch(/^[a-f0-9]{40}$/)
      expect(row.base).toMatch(/^[a-f0-9]{40}$/)
    }
    expect(() => select(inputs, ['example/project2'])).toThrow('Missing TypeScript medium')
  })
  it('writes one verified issue in the upstream format and keeps metadata private', async () => {
    const repo = makeRepo({
      base: { 'README.md': 'start\n' },
      changes: [{ 'a.ts': 'const bad = 1\n' }],
    })
    const provider = await startScriptedProvider((req) => {
      if (textOf(req.messages[0]).includes('independent verifier')) {
        return {
          content: JSON.stringify({
            verdict: 'confirmed',
            reason: 'The caller receives the wrong value.',
            evidence: ['a.ts:1'],
          }),
        }
      }
      return {
        review: {
          summary: 'Test',
          walkthrough: [],
          candidates: [
            {
              path: 'a.ts',
              line: 1,
              title: 'Value changes',
              severity: 'major',
              trigger: 'Calling load.',
              consequence: 'The result is wrong.',
              explanation: 'PRIVATE_NOTE',
              evidence: ['a.ts:1'],
              suggestion: null,
            },
          ],
        },
      }
    })
    cleanup.push(repo.cleanup, provider.close)
    const row = { ...entry(1), base: repo.commits.base, head: repo.commits.head }
    const model = { baseUrl: provider.baseUrl, model: 'fixture' }
    const { metadata, output } = await reviewOne(repo.dir, row, model, 2)
    expect(metadata).toMatchObject({ complete: true, secondReads: 1 })
    expect(metadata.chargedTokens).toBeGreaterThan(0)
    expect(output.pr).toEqual({ repo: row.repo, pr_number: 1, base: row.base, head: row.head })
    expect(output.findings).toEqual([
      {
        file: 'a.ts',
        start_line: 1,
        end_line: 1,
        message: expect.stringContaining('The caller receives the wrong value.'),
        producer: output.agent,
      },
    ])
    expect(JSON.stringify(output)).not.toContain('PRIVATE_NOTE')
    expect(output).not.toHaveProperty('usage')
    await expect(reviewOne(repo.dir, { ...row, head: row.base }, model, 1)).rejects.toThrow(
      'not reviewable',
    )
  })
})
