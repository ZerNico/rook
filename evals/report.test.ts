import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { cases } from './cases'
import { heuristicModel } from './heuristic-model'
import { buildReport, reportSchemaVersion, reserveReport, UsageError, writeReport } from './report'
import type { Report } from './report'
import { classifyError, formatPairs, formatScores, runCase, scorePairs } from './score'
import type { CaseScore } from './score'
import { startScriptedProvider } from './scripted-provider'
import type { Script } from './scripted-provider'
import { suiteDigest, suiteVersion } from './suite'

const run = promisify(execFile)
const root = join(import.meta.dirname, '..')
const scratch = mkdtempSync(join(tmpdir(), 'rook-report-'))
const providers: Array<{ close: () => Promise<void> }> = []
afterAll(async () => {
  for (const p of providers) {
    await p.close()
  }
  rmSync(scratch, { recursive: true, force: true })
})

const withUsage = (name: string, ms: number, over: Partial<CaseScore> = {}): CaseScore => ({
  name,
  kind: name.endsWith('/clean') ? 'clean' : 'regression',
  ok: true,
  found: name.endsWith('/clean') ? 0 : 1,
  missed: 0,
  falsePositives: 0,
  invalidAnchors: 0,
  duplicates: 0,
  rejected: 0,
  complete: true,
  ms,
  usage: { inputTokens: 100, outputTokens: 10, toolCalls: 3 },
  ...over,
})

const pairCases = (pair: string) => cases.filter((c) => c.pair === pair)

/** Run the node CLI in a child process, never touching a real endpoint. */
const cli = async (extra: Array<string>, env: Record<string, string> = {}) => {
  try {
    const out = await run(join(root, 'node_modules/.bin/vpx'), ['./evals/run.ts', ...extra], {
      cwd: root,
      env: { PATH: process.env.PATH, ...env },
      timeout: 90_000,
    })
    return { code: 0, stdout: out.stdout, stderr: out.stderr }
  } catch (error) {
    // execFile rejects with the exit code and both streams attached.
    const failure = typeof error === 'object' && error !== null ? error : {}
    return {
      code: 'code' in failure && typeof failure.code === 'number' ? failure.code : 1,
      stdout: 'stdout' in failure && typeof failure.stdout === 'string' ? failure.stdout : '',
      stderr: 'stderr' in failure && typeof failure.stderr === 'string' ? failure.stderr : '',
    }
  }
}

const isReport = (value: unknown): value is Report =>
  typeof value === 'object' &&
  value !== null &&
  'schemaVersion' in value &&
  value.schemaVersion === reportSchemaVersion &&
  'cases' in value &&
  Array.isArray(value.cases)

/** Parse a report and check its outline, so the assertions below see a typed value. */
const parseReport = (source: string): Report => {
  const value: unknown = JSON.parse(source)
  if (!isReport(value)) {
    throw new Error('not a report')
  }
  return value
}

describe('report', () => {
  it('summarizes counts and timing per case and in total', () => {
    const selected = [...pairCases('paginate'), ...pairCases('cache-key')]
    const scores = [
      withUsage('paginate/regression', 10),
      withUsage('paginate/clean', 40, { ok: false, falsePositives: 1 }),
      withUsage('cache-key/regression', 20, {
        usage: { inputTokens: null, outputTokens: null, toolCalls: 2 },
      }),
      withUsage('cache-key/clean', 30),
    ]
    const report = buildReport({
      mode: 'scripted-offline',
      split: 'held-out',
      pairIds: [],
      selected,
      scores,
      pairs: scorePairs(selected, scores),
      now: new Date('2026-01-02T03:04:05Z'),
    })
    expect(report).toMatchObject({
      schemaVersion: reportSchemaVersion,
      generatedAt: '2026-01-02T03:04:05.000Z',
      suite: { version: suiteVersion, digest: suiteDigest(selected) },
      mode: 'scripted-offline',
      selection: { split: 'held-out', pairs: null },
      finished: true,
      totals: {
        selectedCases: 4,
        ranCases: 4,
        passedCases: 3,
        pairs: 2,
        pairsResolved: 1,
        regressionsFound: 2,
        cleanSilent: 1,
        ms: 100,
        medianMs: 25,
        p95Ms: 40,
        inputTokens: 300,
        outputTokens: 30,
        toolCalls: 11,
        casesWithoutUsage: 1,
      },
    })
    expect(report.cases.map((c) => [c.name, c.pair, c.ms, c.toolCalls])).toEqual([
      ['paginate/regression', 'paginate', 10, 3],
      ['paginate/clean', 'paginate', 40, 3],
      ['cache-key/regression', 'cache-key', 20, 2],
      ['cache-key/clean', 'cache-key', 30, 3],
    ])
    expect(report.cases[2]).toMatchObject({ inputTokens: null, outputTokens: null, error: null })
    expect(report.pairs.map((p) => [p.pair, p.split, p.resolved])).toEqual([
      ['paginate', 'held-out', false],
      ['cache-key', 'held-out', true],
    ])
  })

  it('marks an interrupted run as unfinished and keeps nearest-rank percentiles', () => {
    const selected = pairCases('paginate')
    const scores = [withUsage('paginate/regression', 7)]
    const report = buildReport({
      mode: 'live',
      split: 'all',
      pairIds: ['paginate'],
      selected,
      scores,
      pairs: scorePairs(selected, scores),
    })
    expect(report.finished).toBe(false)
    expect(report.selection.pairs).toEqual(['paginate'])
    expect(report.totals).toMatchObject({ ranCases: 1, selectedCases: 2, medianMs: 7, p95Ms: 7 })
    const twenty = Array.from({ length: 20 }, (_, i) => withUsage('paginate/regression', i + 1))
    expect(
      buildReport({ mode: 'live', split: 'all', pairIds: [], selected, scores: twenty, pairs: [] })
        .totals,
    ).toMatchObject({ p95Ms: 19, medianMs: 10.5 })
  })

  it('keeps prompts, provider details, credentials and error text out of report and console', async () => {
    const secrets = {
      key: 'sk-test-SECRET-0123456789',
      model: 'private-model-name-7',
      host: 'private-gateway.example.invalid',
    }
    const leaky: Script = () => ({
      status: 502,
      body: {
        error: {
          message: `upstream https://${secrets.host}/v1 refused ${secrets.model} for Bearer ${secrets.key}`,
        },
      },
    })
    const provider = await startScriptedProvider(leaky)
    providers.push(provider)
    const selected = pairCases('paginate')
    const scores = await Promise.all(
      selected.map((c) =>
        runCase(c, { baseUrl: provider.baseUrl, model: secrets.model, apiKey: secrets.key }),
      ),
    )
    expect(scores.every((s) => !s.ok && s.error !== undefined)).toBe(true)
    const report = JSON.stringify(
      buildReport({
        mode: 'live',
        split: 'all',
        pairIds: ['paginate'],
        selected,
        scores,
        pairs: scorePairs(selected, scores),
      }),
    )
    const printed = `${formatScores(scores)}\n${formatPairs(scorePairs(selected, scores))}`
    const hostPort = new URL(provider.baseUrl).host
    const prompts = provider.raw.join('\n')
    expect(prompts).toContain('pageSize')
    for (const output of [report, printed]) {
      for (const secret of [...Object.values(secrets), provider.baseUrl, hostPort, '127.0.0.1']) {
        expect(output).not.toContain(secret)
      }
      expect(output).not.toMatch(/https?:\/\//)
      expect(output).not.toContain('Bearer')
      // No fixture source or title either: only names, counts and times.
      expect(output).not.toContain('pageSize')
      expect(output).not.toContain(selected[0]?.title ?? 'x')
    }
    expect(parseReport(report).cases.map((c) => c.error)).toEqual(['provider', 'provider'])
  }, 60_000)

  it('reduces error messages to a fixed set of words', () => {
    expect(classifyError(new Error('Provider base URL is not a valid URL'))).toBe('configuration')
    expect(classifyError(new Error('request timed out after 30s'))).toBe('timeout')
    expect(classifyError(new Error('The operation was aborted'))).toBe('aborted')
    expect(classifyError(new Error('HTTP 502 from provider'))).toBe('provider')
    expect(classifyError(new Error('unexpected shape near sk-123'))).toBe('other')
    // A raw message smuggled past the type system still cannot reach the report.
    const forged = Object.assign(withUsage('paginate/clean', 1), {
      error: 'https://x.invalid sk-123',
    })
    const report = buildReport({
      mode: 'live',
      split: 'all',
      pairIds: [],
      selected: pairCases('paginate'),
      scores: [forged],
      pairs: [],
    })
    expect(report.cases[0]?.error).toBe('other')
  })

  it('never overwrites a report and writes valid JSON with owner-only access', () => {
    const path = join(scratch, 'one.json')
    reserveReport(path)
    expect(existsSync(path)).toBe(true)
    expect(() => reserveReport(path)).toThrow(UsageError)
    expect(() => reserveReport(path)).toThrow(/already exists/)
    const selected = pairCases('paginate')
    const report = buildReport({
      mode: 'scripted-offline',
      split: 'all',
      pairIds: [],
      selected,
      scores: [],
      pairs: [],
    })
    writeReport(path, report)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
      schemaVersion: 1,
      finished: false,
    })
    expect(statSync(path).mode & 0o077).toBe(0)
    // The error names no path.
    expect(() => reserveReport(join(scratch, 'missing', 'dir', 'r.json'))).toThrow(
      /^The report file cannot be created$/,
    )
  })
})

describe('runner', () => {
  it('writes a report for an offline pair run and exits cleanly', async () => {
    const path = join(scratch, 'offline.json')
    const out = await cli(['--pair', 'cache-key', '--report', path])
    expect(out.code, out.stderr).toBe(0)
    const report = parseReport(readFileSync(path, 'utf8'))
    expect(report).toMatchObject({
      mode: 'scripted-offline',
      finished: true,
      suite: { version: suiteVersion, digest: suiteDigest(pairCases('cache-key')) },
      totals: { ranCases: 2, passedCases: 2, pairsResolved: 1 },
    })
    expect(out.stdout).toContain(`suite version ${suiteVersion}`)
    expect(report.cases.every((c) => c.ms >= 0)).toBe(true)
  }, 120_000)

  it('refuses to overwrite an existing report, before running anything', async () => {
    const path = join(scratch, 'taken.json')
    writeFileSync(path, 'keep')
    const out = await cli(['--pair', 'cache-key', '--report', path])
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('already exists')
    expect(out.stdout).toBe('')
    expect(readFileSync(path, 'utf8')).toBe('keep')
    const missing = await cli(['--report'])
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain('--report needs a value')
  }, 120_000)

  it('does not print the endpoint, host or model for a live run, or the key file path', async () => {
    const provider = await startScriptedProvider(heuristicModel)
    providers.push(provider)
    const keyFile = join(scratch, 'key-file-path-marker')
    writeFileSync(keyFile, 'sk-test-live-key\n')
    const path = join(scratch, 'live.json')
    const env = {
      ROOK_MODEL_BASE_URL: provider.baseUrl,
      ROOK_MODEL: 'private-model-name-9',
      ROOK_MODEL_API_KEY_FILE: keyFile,
    }
    const out = await cli(['--live', '--pair', 'cache-key', '--report', path], env)
    expect(out.code, out.stderr).toBe(0)
    expect(out.stderr).toContain('configured endpoint')
    const seen = `${out.stdout}\n${out.stderr}\n${readFileSync(path, 'utf8')}`
    for (const secret of [
      provider.baseUrl,
      new URL(provider.baseUrl).host,
      '127.0.0.1',
      'private-model-name-9',
      'key-file-path-marker',
      'sk-test-live-key',
    ]) {
      expect(seen).not.toContain(secret)
    }
    expect(parseReport(readFileSync(path, 'utf8')).mode).toBe('live')
    expect(provider.requests.every((r) => r.model === 'private-model-name-9')).toBe(true)
    expect(provider.requests.length).toBeGreaterThan(0)
  }, 120_000)

  it('fails live settings without echoing them', async () => {
    const withCredentials = await cli(['--live', '--pair', 'cache-key'], {
      ROOK_MODEL_BASE_URL: 'https://user:hunter2@leak-host.invalid/v1',
      ROOK_MODEL: 'private-model-name-9',
    })
    const unreadable = await cli(['--live', '--pair', 'cache-key'], {
      ROOK_MODEL_BASE_URL: 'https://leak-host.invalid/v1',
      ROOK_MODEL: 'private-model-name-9',
      ROOK_MODEL_API_KEY_FILE: join(scratch, 'does-not-exist-marker'),
    })
    for (const out of [withCredentials, unreadable]) {
      expect(out.code).toBe(1)
      expect(out.stdout).toBe('')
      for (const secret of [
        'hunter2',
        'leak-host',
        'private-model-name-9',
        'does-not-exist-marker',
      ]) {
        expect(out.stderr).not.toContain(secret)
      }
    }
  }, 120_000)
})
