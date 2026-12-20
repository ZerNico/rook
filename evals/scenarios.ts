import { reporting } from './scripted-provider'
// Scripted pipeline scenarios. Each one drives a fixed, deliberately misbehaving "model" through the
// real review pipeline and checks what the scorer reports. They exist to test Rook's validation,
// verification and scoring, not review quality, so they never run against a live endpoint and
// carry no information about any model.
import { cases } from './cases'
import type { CaseScore } from './score'
import { runCase } from './score'
import { startScriptedProvider } from './scripted-provider'
import type { Script } from './scripted-provider'

export interface Scenario {
  name: string
  /** What the scenario shows about the pipeline. */
  purpose: string
  /** Fixture to review: one of the cases. */
  caseName: string
  script: Script
  /** Fields of the score that must match exactly. */
  expect: Partial<CaseScore>
}

const isVerifier = (system: string) => system.includes('independent verifier')
const systemOf = (req: Parameters<Script>[0]) =>
  req.messages.flatMap((m) =>
    m.role === 'system' && typeof m.content === 'string' ? [m.content] : [],
  )[0] ?? ''

const candidate = (path: string, line: number, title: string) => ({
  path,
  line,
  title,
  severity: 'major',
  trigger: 'Some input.',
  consequence: 'Something breaks.',
  explanation: 'Because of the change.',
  evidence: [`${path}:${line}: the changed line`],
  suggestion: null,
})

/** A model that stops investigating at once and returns the given candidates and verdicts. */
const fixed =
  (candidates: Array<ReturnType<typeof candidate>>, verdict: 'confirmed' | 'rejected'): Script =>
  (req) => {
    if (isVerifier(systemOf(req))) {
      return req.response_format
        ? { content: JSON.stringify({ verdict, reason: 'scripted', evidence: [] }) }
        : { content: 'done' }
    }
    return reporting(req)
      ? { review: { summary: 'scripted', notes: [], walkthrough: [], candidates } }
      : { content: 'done' }
  }

const SRC = 'src/users.ts'

export const scenarios: Array<Scenario> = [
  {
    name: 'invented-anchor',
    purpose:
      'A claim anchored on an unchanged line is rejected as invalid and the real defect is missed.',
    caseName: 'null-lookup/regression',
    script: fixed([candidate(SRC, 2, 'Invented problem')], 'confirmed'),
    expect: {
      ok: false,
      found: 0,
      missed: 1,
      falsePositives: 0,
      invalidAnchors: 1,
      complete: true,
    },
  },
  {
    name: 'duplicate-claims',
    purpose:
      'Two claims on the same anchor with similar titles produce one finding and one counted duplicate.',
    caseName: 'null-lookup/regression',
    script: fixed(
      [candidate(SRC, 10, 'Null result'), candidate(SRC, 10, 'Null result, other wording')],
      'confirmed',
    ),
    expect: { ok: true, found: 1, missed: 0, falsePositives: 0, duplicates: 1, complete: true },
  },
  {
    name: 'wrong-but-valid-anchor',
    purpose: 'A confirmed claim on a different added line is a false positive and a miss.',
    caseName: 'null-lookup/regression',
    script: fixed([candidate(SRC, 8, 'Signature changed')], 'confirmed'),
    expect: { ok: false, found: 0, missed: 1, falsePositives: 1, complete: true },
  },
  {
    name: 'claim-rejected-by-verifier',
    purpose: 'A correct claim that the verifier rejects is a miss, not a finding.',
    caseName: 'null-lookup/regression',
    script: fixed([candidate(SRC, 10, 'Null result')], 'rejected'),
    expect: { ok: false, found: 0, missed: 1, falsePositives: 0, rejected: 1, complete: true },
  },
  {
    name: 'false-claim-on-clean-half',
    purpose: 'A confirmed claim on a clean half is a false positive.',
    caseName: 'null-lookup/clean',
    script: fixed([candidate(SRC, 10, 'Null result')], 'confirmed'),
    expect: { ok: false, found: 0, missed: 0, falsePositives: 1, complete: true },
  },
  {
    name: 'never-stops-investigating',
    purpose: 'A model that keeps calling tools exhausts the turn limit, so the run is incomplete.',
    caseName: 'null-lookup/clean',
    script: (req) =>
      reporting(req)
        ? {
            review: {
              summary: 'scripted',
              walkthrough: [],
              candidates: [],
              files: [{ id: 1, status: 'open' }],
            },
          }
        : { toolCalls: [{ name: 'findFiles', arguments: { glob: '**/*.ts' } }] },
    expect: { ok: false, found: 0, missed: 0, falsePositives: 0, complete: false },
  },
  {
    name: 'provider-failure',
    purpose: 'A failing endpoint becomes a failed score with an error, never a clean pass.',
    caseName: 'null-lookup/clean',
    script: () => ({ status: 500, body: { error: { message: 'scripted outage' } } }),
    expect: { ok: false, complete: false },
  },
]

/** Fields of the score that differ from what the scenario expects. */
export const mismatches = (scenario: Scenario, score: CaseScore) => {
  const actual = new Map(Object.entries(score))
  return Object.entries(scenario.expect).flatMap(([key, expected]) =>
    actual.get(key) === expected
      ? []
      : [`${key}: expected ${String(expected)}, got ${String(actual.get(key))}`],
  )
}

export const runScenario = async (scenario: Scenario): Promise<CaseScore> => {
  const c = cases.find((x) => x.name === scenario.caseName)
  if (!c) {
    throw new Error(`Unknown case ${scenario.caseName}`)
  }
  const provider = await startScriptedProvider(scenario.script)
  try {
    return await runCase(c, { baseUrl: provider.baseUrl, model: 'scripted' })
  } finally {
    await provider.close()
  }
}
