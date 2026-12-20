import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cases } from '../../../evals/cases'
import { heuristicModel } from '../../../evals/heuristic-model'
import { bareClone, makeRepo } from '../../../evals/repo'
import { startScriptedProvider } from '../../../evals/scripted-provider'
import { renderMarkdown } from '../src/render'

const root = resolve(import.meta.dirname, '../../..')
const vpx = join(root, 'node_modules/.bin/vpx')
const main = join(root, 'apps/cli/src/main.ts')

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn()
  }
})

const cli = (
  args: Array<string>,
  env: Record<string, string> = {},
  onSpawn?: (kill: () => void) => void,
) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn(vpx, [main, ...args], {
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => (stdout += d))
    child.stderr.on('data', (d: Buffer) => (stderr += d))
    child.on('close', (code) => done({ code, stdout, stderr }))
    onSpawn?.(() => child.kill('SIGINT'))
  })

const fixture = (i: number) => {
  const c = cases[i]
  const repo = makeRepo({ base: c.base, changes: [c.change] })
  cleanup.push(repo.cleanup)
  return repo
}

describe('rook CLI', () => {
  it('resolves model limits without credentials and rejects conflicting sizes before inference', async () => {
    const repo = fixture(0)
    const baseArgs = [
      'review',
      '-C',
      repo.dir,
      '--base',
      'main',
      '--head',
      'feature',
      '--context-only',
      '--format',
      'json',
    ]
    const ctx = await cli([...baseArgs, '--context-window', '32768', '--max-output', '2048'], {
      ROOK_MODEL_CONTEXT_WINDOW_TOKENS: '65536',
      ROOK_MODEL_MAX_INPUT_TOKENS: '20000',
    })
    expect(ctx.code).toBe(0)
    expect(JSON.parse(ctx.stdout)).toMatchObject({
      limits: {
        source: 'manual',
        contextWindowTokens: 32_768,
        maxInputTokens: 20_000,
        maxOutputTokens: 2048,
      },
    })
    const invalid = await cli([...baseArgs, '--context-window', '8192', '--max-output', '8000'])
    expect(invalid.code).toBe(1)
    expect(invalid.stderr).toContain('Reserve at least')
    const malformed = await cli([...baseArgs, '--context-window', '32k'])
    expect(malformed.code).toBe(1)
    expect(malformed.stderr).toContain('requires an integer')
  })
  it('reviews a regression and a clean case end to end', async () => {
    const provider = await startScriptedProvider(heuristicModel)
    cleanup.push(() => provider.close())
    const env = { ROOK_MODEL_BASE_URL: provider.baseUrl, ROOK_MODEL: 'scripted' }

    const bug = fixture(0)
    const json = await cli(
      ['review', '-C', bug.dir, '--base', 'main', '--head', 'feature', '--format', 'json'],
      env,
    )
    expect(json.code).toBe(0)
    const result: unknown = JSON.parse(json.stdout)
    expect(result).toMatchObject({ complete: true, findings: [{ path: 'src/users.ts', line: 10 }] })
    expect(json.stderr).toContain('[verifying] [1/1]')

    const previous = join(bug.dir, 'previous.json')
    writeFileSync(previous, json.stdout)
    const compared = await cli(
      ['review', '-C', bug.dir, '--base', 'main', '--head', 'feature', '--previous', previous],
      env,
    )
    expect(compared.code).toBe(0)
    expect(compared.stdout).toContain('Already reported in an earlier review')
    expect(compared.stdout).toContain('No new findings')
    expect(compared.stdout).not.toContain('No issues found')

    const clean = fixture(1)
    const md = await cli(
      ['review', '-C', clean.dir, '--base', 'main', '--head', 'feature', '--quiet'],
      env,
    )
    expect(md.code).toBe(0)
    expect(md.stdout).toContain('**No issues found.**')
    expect(md.stderr).toBe('')
  }, 30_000)

  it('accepts commit ids in a bare repository and an API key file', async () => {
    const provider = await startScriptedProvider(heuristicModel)
    cleanup.push(() => provider.close())
    const repo = fixture(0)
    const bare = bareClone(repo)
    cleanup.push(bare.cleanup)
    const dir = mkdtempSync(join(tmpdir(), 'rook-key-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'key'), 'sk-file-key\n')
    const out = await cli(
      [
        'review',
        '--repo',
        bare.dir,
        '--base',
        repo.commits.base,
        '--head',
        repo.commits.head,
        '--api-key-file',
        join(dir, 'key'),
        '--quiet',
      ],
      { ROOK_MODEL_BASE_URL: provider.baseUrl, ROOK_MODEL: 'scripted' },
    )
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('`src/users.ts:10`')
    expect(provider.headers[0]?.authorization).toBe('Bearer sk-file-key')
  }, 30_000)

  it('shows context without inference and explains policy', async () => {
    const repo = makeRepo({
      base: {
        ...cases[0].base,
        '.coderabbit.yaml': 'reviews:\n  path_filters: ["!**/*.md"]\n',
        'AGENTS.md': 'Rules.',
      },
      changes: [{ ...cases[0].change, 'docs/notes.md': 'hi\n' }],
    })
    cleanup.push(repo.cleanup)
    const ctx = await cli([
      'review',
      '-C',
      repo.dir,
      '--base',
      'main',
      '--head',
      'feature',
      '--context-only',
    ])
    expect(ctx.code).toBe(0)
    expect(ctx.stdout).toContain('   10 +   if (!user) return null')
    expect(ctx.stdout).toContain('- docs/notes.md: excluded: excluded by path filter')

    const explain = await cli([
      'config',
      'explain',
      '-C',
      repo.dir,
      '--rev',
      'main',
      '--path',
      'docs/notes.md',
    ])
    expect(explain.code).toBe(0)
    expect(explain.stdout).toContain('Sources: built-in defaults, .coderabbit.yaml (CodeRabbit V2)')
    expect(explain.stdout).toContain('path docs/notes.md: excluded: excluded by path filter')
  }, 30_000)

  it('tests a provider and reports failures with exit code 1', async () => {
    const good = await startScriptedProvider((req) => {
      if (req.response_format) {
        return { content: JSON.stringify({ answer: 42, unit: 'm' }) }
      }
      if (req.tools && !req.messages.some((m) => m.role === 'tool')) {
        return { toolCalls: [{ name: 'lookupCode', arguments: { key: 'alpha' } }] }
      }
      return { content: String(req.messages.find((m) => m.role === 'tool')?.content ?? 'OK') }
    })
    cleanup.push(() => good.close())
    const ok = await cli(['provider', 'test', '--base-url', good.baseUrl, '--model', 'm'])
    expect(ok.code).toBe(0)
    expect(ok.stdout).toContain('ok    Tool call round-trip')

    const bad = await startScriptedProvider(() => ({ content: 'no tools here' }))
    cleanup.push(() => bad.close())
    const fail = await cli(['provider', 'test', '--base-url', bad.baseUrl, '--model', 'm'])
    expect(fail.code).toBe(1)
    expect(fail.stdout).toContain('FAIL  Tool call round-trip')
  }, 30_000)

  it('cancels on SIGINT with exit code 130', async () => {
    const provider = await startScriptedProvider(() => 'hang')
    cleanup.push(() => provider.close())
    const repo = fixture(0)
    let kill: (() => void) | undefined
    const run = cli(
      ['review', '-C', repo.dir, '--base', 'main', '--head', 'feature'],
      {
        ROOK_MODEL_BASE_URL: provider.baseUrl,
        ROOK_MODEL: 'scripted',
      },
      (k) => (kill = k),
    )
    while (provider.requests.length === 0) {
      await sleep(20)
    }
    kill?.()
    const out = await run
    expect(out.code).toBe(130)
    expect(out.stderr).toContain('Cancelled.')
  }, 30_000)

  it('rejects ambiguous key configuration and bad usage', async () => {
    const both = await cli(
      ['review', '--base', 'main', '--base-url', 'http://127.0.0.1:9/v1', '--model', 'm'],
      {
        ROOK_MODEL_API_KEY: 'a',
        ROOK_MODEL_API_KEY_FILE: '/nonexistent',
      },
    )
    expect(both.code).toBe(1)
    expect(both.stderr).toContain('not both')
    const missing = await cli(['review'])
    expect(missing.stderr).toContain('--base is required')
  }, 30_000)
})

describe('markdown rendering', () => {
  it('keeps unresolved checks separate and prints a repeated scenario once', () => {
    const explanation = 'The lookup fails on a miss.'
    const md = renderMarkdown(
      {
        summary: 'Changes lookup.',
        walkthrough: [],
        complete: false,
        skipped: [],
        coverage: {
          groupsPlanned: 1,
          groupsCompleted: 1,
          filesPlanned: 1,
          filesCompleted: 1,
          changedLines: 5,
          reviewedLines: 5,
          contextWindowTokens: 32_768,
          contextRetries: 0,
          unverified: 1,
        },
        findings: [
          {
            path: 'a.ts',
            line: 1,
            severity: 'major',
            title: 'Lookup fails',
            explanation,
            failureScenario: ` ${explanation} `,
            evidence: [],
          },
        ],
        rejected: [
          { title: 'Pending claim', reason: 'Not verified because time ran out' },
          { title: 'Another claim', reason: 'Ruled out during verification.' },
        ],
        usage: { inputTokens: 123, outputTokens: 20, toolCalls: 1 },
      },
      { base: 'main', head: 'HEAD', model: 'test' },
    )
    expect(md.split(explanation)).toHaveLength(2)
    expect(md).toContain('## Verification pending\n- Pending claim')
    expect(md).toContain('## Set aside\n- Another claim')
    expect(md).not.toContain('## Not reviewed')
  })

  it('does not report a rechecked issue as a clean review', () => {
    const md = renderMarkdown(
      {
        summary: 'Updated lookup.',
        walkthrough: [],
        findings: [],
        complete: true,
        rejected: [],
        skipped: [],
        usage: { inputTokens: 100, outputTokens: 1, toolCalls: 0 },
        followUp: {
          previousId: 'prior',
          head: 'b'.repeat(40),
          changedFiles: 1,
          impactedFiles: 0,
          reusedFiles: 0,
          findings: [{ path: 'a.ts', line: 1, title: 'Lookup fails', status: 'still-present' }],
        },
      },
      { base: 'main', head: 'HEAD', model: 'test' },
    )
    expect(md).not.toContain('No issues found')
    expect(md).toContain('No new findings')
  })
  it('distinguishes a partial stage from an unused one', () => {
    const md = renderMarkdown(
      {
        summary: 'Some candidates remain unchecked.',
        walkthrough: [],
        findings: [],
        skipped: [],
        rejected: [],
        complete: false,
        usage: { inputTokens: null, outputTokens: null, toolCalls: 3 },
        diagnostics: {
          stages: {
            investigation: { requests: 3, toolCalls: 2, inputTokens: 2100, outputTokens: 320 },
            synthesis: { requests: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
            verification: { requests: 2, toolCalls: 1, inputTokens: null, outputTokens: null },
          },
          stops: [{ stage: 'verification', code: 'requests' }],
        },
      },
      { base: 'main', head: 'HEAD', model: 'synthetic' },
    )
    expect(md).toContain('| investigation | 3 | 2 | 2100 | 320 |')
    expect(md).toContain('| verification | 2 | 1 | unknown | unknown |')
    expect(md).not.toContain('| synthesis |')
    expect(md).toContain('verification (requests)')
  })
  it('neutralizes HTML and mentions in model text', () => {
    const md = renderMarkdown(
      {
        summary: 'Hi @octocat <img src=x onerror=alert(1)>',
        walkthrough: [],
        findings: [],
        rejected: [],
        skipped: [],
        complete: false,
        usage: { inputTokens: null, outputTokens: null, toolCalls: 0 },
      },
      { base: 'main', head: 'HEAD', model: 'm' },
    )
    expect(md).not.toContain('<img')
    expect(md).not.toContain('@octocat')
    expect(md).toContain('No verified issues, but the review is incomplete.')
    expect(md).toContain('unknown input tokens')
  })
})
