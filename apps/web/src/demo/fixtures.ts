import type {
  Phase,
  Publication,
  PullRequest,
  Review,
  ReviewCoverage,
  ReviewResult,
} from '@rook/core'

/**
 * Demo-only fixtures. They live in their own module, are only imported by the /demo route,
 * and never touch the network. Production screens never import from here.
 */

export type ScenarioId = 'regression' | 'clean' | 'provider-failure'

export interface ScriptStep {
  /** Virtual milliseconds after the run starts. */
  at: number
  phase: Phase
  message: string
  tool?: string
  path?: string
  completed?: number
  total?: number
}

export interface Scenario {
  id: ScenarioId
  label: string
  blurb: string
  pr: Omit<PullRequest, 'number'> & { number: number }
  repo: string
  diff: string
  steps: Array<ScriptStep>
  outcome: { phase: Phase; error?: string; result?: ReviewResult }
  policy: Array<string>
}

const STORE_DIFF = `diff --git a/src/accounts/store.ts b/src/accounts/store.ts
index 3b1c2de..9f04aa1 100644
--- a/src/accounts/store.ts
+++ b/src/accounts/store.ts
@@ -18,10 +18,10 @@ export interface Account {
   plan: 'free' | 'team' | 'enterprise'
 }

-export function findAccount(id: string): Account {
+export function findAccount(id: string): Account | null {
   const row = db.get('accounts', id)
   if (!row) {
-    throw new NotFoundError('account ' + id)
+    return null
   }
   return toAccount(row)
 }
diff --git a/src/accounts/store.test.ts b/src/accounts/store.test.ts
index 71a0c3e..c2d8f40 100644
--- a/src/accounts/store.test.ts
+++ b/src/accounts/store.test.ts
@@ -9,8 +9,8 @@ describe('findAccount', () => {
   it('returns a known account', () => {
     expect(findAccount('acct_1')?.plan).toBe('team')
   })

-  it('throws for an unknown id', () => {
-    expect(() => findAccount('missing')).toThrow(NotFoundError)
+  it('returns null for an unknown id', () => {
+    expect(findAccount('missing')).toBeNull()
   })
 })
`

const BASE_PR = {
  author: 'mira-s',
  draft: false,
  base: 'main',
  head: 'fix/account-miss',
  headSha: 'a41c9e7d2b6f0c58e3a91d47b2f6c0e8d5a73b19',
  baseSha: '9c1e04b7a3d85f26e0b14c9a7d3e58f1260b4a8c',
  fork: false,
}

// Synthetic counters that match STORE_DIFF: two files and eight changed lines in two groups.
const SMALL_COVERAGE: ReviewCoverage = {
  groupsPlanned: 2,
  groupsCompleted: 2,
  filesPlanned: 2,
  filesCompleted: 2,
  changedLines: 8,
  reviewedLines: 8,
  contextRetries: 0,
  contextWindowTokens: 32_768,
}

export const REGRESSION_RESULT: ReviewResult = {
  coverage: SMALL_COVERAGE,
  // Synthetic per-stage usage that adds up to `usage` below.
  diagnostics: {
    stages: {
      investigation: { requests: 6, toolCalls: 7, inputTokens: 31_400, outputTokens: 1900 },
      synthesis: { requests: 1, toolCalls: 0, inputTokens: 6210, outputTokens: 520 },
      verification: { requests: 3, toolCalls: 4, inputTokens: 10_600, outputTokens: 972 },
    },
    stops: [],
  },
  summary:
    '`findAccount` now returns `null` for an unknown id instead of throwing `NotFoundError`. At least one unchanged caller still assumes an account is always returned.',
  walkthrough: [
    {
      path: 'src/accounts/store.ts',
      description:
        'Changes the miss behaviour of `findAccount` from throwing `NotFoundError` to returning `null`.',
    },
    {
      path: 'src/accounts/store.test.ts',
      description: 'Updates the unit test to expect `null` for an unknown id.',
    },
  ],
  findings: [
    {
      path: 'src/accounts/store.ts',
      line: 24,
      title: 'Unknown account ids now reach callers as null',
      severity: 'major',
      explanation:
        '`findAccount` used to throw on a miss. It now returns `null`, but `renderInvoice` in `src/billing/invoice.ts` still reads `account.plan` directly and was not updated.',
      failureScenario:
        "Generating an invoice for a deleted account passes an unknown id, `findAccount` returns `null`, and `account.plan` throws `TypeError: Cannot read properties of null (reading 'plan')`. The API answers 500 where it used to answer 404.",
      evidence: [
        'src/billing/invoice.ts:41  const account = findAccount(order.accountId)',
        'src/billing/invoice.ts:42  const tier = account.plan  // no null check',
        'Searched "findAccount(": 4 callers, none besides the new test handles null',
      ],
      suggestion:
        'Keep throwing in `findAccount` and add a separate `maybeFindAccount` that returns null, or handle the null in each caller before reading `plan`.',
    },
  ],
  rejected: [
    {
      title: 'Missing await in billing/ledger.ts',
      reason: '`getBalance` is synchronous in this revision, so the call is not a promise.',
    },
  ],
  skipped: [{ path: 'pnpm-lock.yaml', reason: 'Excluded by path filter (lockfile)' }],
  complete: true,
  usage: { inputTokens: 48_210, outputTokens: 3392, toolCalls: 11 },
}

export const CLEAN_RESULT: ReviewResult = {
  coverage: SMALL_COVERAGE,
  summary:
    '`findAccount` now returns `null` for an unknown id. Every caller already handles that case, so no regression was found.',
  walkthrough: REGRESSION_RESULT.walkthrough,
  findings: [],
  rejected: [
    {
      title: 'Unknown account ids now reach callers as null',
      reason:
        'All four callers guard the result. `renderInvoice` returns `notFound()` at src/billing/invoice.ts:42 before reading `plan`.',
    },
  ],
  skipped: [{ path: 'pnpm-lock.yaml', reason: 'Excluded by path filter (lockfile)' }],
  complete: true,
  usage: { inputTokens: 44_870, outputTokens: 2410, toolCalls: 11 },
}

const PREP: Array<ScriptStep> = [
  { at: 0, phase: 'queued', message: 'Waiting for a free review slot' },
  { at: 1500, phase: 'preparing', message: 'Resolved merge base 9c1e04b' },
  { at: 2300, phase: 'preparing', message: 'Pinned head a41c9e7 and base 9c1e04b' },
  { at: 3200, phase: 'preparing', message: '3 changed files, 2 in scope' },
  { at: 3900, phase: 'preparing', message: 'pnpm-lock.yaml excluded by path filter' },
]

const INVESTIGATE: Array<ScriptStep> = [
  {
    at: 4800,
    phase: 'investigating',
    message: 'Viewed diff',
    tool: 'getDiff',
    path: 'src/accounts/store.ts',
    completed: 0,
    total: 2,
  },
  {
    at: 6200,
    phase: 'investigating',
    message: 'Read lines 1-60',
    tool: 'readFile',
    path: 'src/accounts/store.ts',
  },
  {
    at: 7400,
    phase: 'investigating',
    message: 'Read lines 1-30',
    tool: 'readFile',
    path: 'src/accounts/store.test.ts',
  },
  {
    at: 8800,
    phase: 'investigating',
    message: 'findAccount( in **/*.ts · 4 matches',
    tool: 'searchCode',
  },
  {
    at: 10_400,
    phase: 'investigating',
    message: 'Read lines 28-60',
    tool: 'readFile',
    path: 'src/billing/invoice.ts',
    completed: 1,
    total: 2,
  },
  {
    at: 11_800,
    phase: 'investigating',
    message: 'Read lines 1-44',
    tool: 'readFile',
    path: 'src/billing/refunds.ts',
  },
  {
    at: 13_000,
    phase: 'investigating',
    message: 'NotFoundError in **/*.ts · 6 matches',
    tool: 'searchCode',
  },
  {
    at: 14_400,
    phase: 'investigating',
    message: 'Read lines 1-52',
    tool: 'readFile',
    path: 'src/api/accounts-route.ts',
  },
  {
    at: 15_600,
    phase: 'investigating',
    message: '2 candidate findings to check',
    completed: 2,
    total: 2,
  },
]

export const SCENARIOS: Record<ScenarioId, Scenario> = {
  regression: {
    id: 'regression',
    label: 'Regression',
    blurb: 'A lookup starts returning null. An unchanged caller dereferences it.',
    repo: 'northwind/ledger',
    pr: {
      ...BASE_PR,
      number: 482,
      title: 'Return null from findAccount when the id is unknown',
      url: 'https://github.com/northwind/ledger/pull/482',
    },
    diff: STORE_DIFF,
    policy: [
      'REVIEW.md (root): Prefer explicit null handling over throwing in data-access helpers.',
      'AGENTS.md (src/billing): Invoice code must not assume an account exists.',
    ],
    steps: [
      ...PREP,
      ...INVESTIGATE,
      {
        at: 17_000,
        phase: 'verifying',
        message: 'Checking: unknown ids now reach callers as null',
        completed: 0,
        total: 2,
      },
      {
        at: 19_500,
        phase: 'verifying',
        message: 'Opening the caller in src/billing/invoice.ts',
        tool: 'readFile',
        path: 'src/billing/invoice.ts',
        completed: 0,
        total: 2,
      },
      {
        at: 22_000,
        phase: 'verifying',
        message: 'Confirmed: no null check before account.plan',
        completed: 1,
        total: 2,
      },
      {
        at: 24_000,
        phase: 'verifying',
        message: 'Checking: missing await in billing/ledger.ts',
        completed: 1,
        total: 2,
      },
      {
        at: 26_500,
        phase: 'verifying',
        message: 'Dropped: getBalance is synchronous',
        completed: 2,
        total: 2,
      },
      { at: 27_500, phase: 'completed', message: 'Review complete' },
    ],
    outcome: { phase: 'completed', result: REGRESSION_RESULT },
  },
  clean: {
    id: 'clean',
    label: 'Guarded caller',
    blurb: 'The same change, but every caller already checks for null. Rook should stay quiet.',
    repo: 'northwind/ledger',
    pr: {
      ...BASE_PR,
      number: 479,
      head: 'fix/account-miss-guarded',
      title: 'Return null from findAccount (callers already guarded)',
      url: 'https://github.com/northwind/ledger/pull/479',
    },
    diff: STORE_DIFF,
    policy: [
      'REVIEW.md (root): Prefer explicit null handling over throwing in data-access helpers.',
    ],
    steps: [
      ...PREP,
      ...INVESTIGATE.slice(0, -1),
      { at: 15_600, phase: 'investigating', message: '1 candidate finding to check' },
      {
        at: 17_000,
        phase: 'verifying',
        message: 'Checking: unknown ids now reach callers as null',
        completed: 0,
        total: 1,
      },
      {
        at: 19_500,
        phase: 'verifying',
        message: 'Opening the caller in src/billing/invoice.ts',
        tool: 'readFile',
        path: 'src/billing/invoice.ts',
        completed: 0,
        total: 1,
      },
      {
        at: 22_500,
        phase: 'verifying',
        message: 'Dropped: caller returns notFound() when the account is null',
        completed: 1,
        total: 1,
      },
      { at: 23_500, phase: 'completed', message: 'Review complete' },
    ],
    outcome: { phase: 'completed', result: CLEAN_RESULT },
  },
  'provider-failure': {
    id: 'provider-failure',
    label: 'Provider failure',
    blurb:
      'The model endpoint rate-limits and then times out. The run fails loudly; it is never called clean.',
    repo: 'northwind/ledger',
    pr: {
      ...BASE_PR,
      number: 485,
      head: 'chore/invoice-rounding',
      title: 'Round invoice totals to the currency minor unit',
      url: 'https://github.com/northwind/ledger/pull/485',
    },
    diff: STORE_DIFF,
    policy: ['AGENTS.md (root): Money values are integers in minor units.'],
    steps: [
      ...PREP,
      ...INVESTIGATE.slice(0, 4),
      {
        at: 11_000,
        phase: 'investigating',
        message: 'Provider returned 429, retrying in 6s (attempt 1 of 3)',
      },
      {
        at: 17_000,
        phase: 'investigating',
        message: 'Waiting for provider: rate limit has not cleared',
      },
      {
        at: 21_000,
        phase: 'investigating',
        message: 'Provider returned 429, retrying in 12s (attempt 2 of 3)',
      },
      { at: 30_000, phase: 'failed', message: 'Provider did not respond within the run budget' },
    ],
    outcome: {
      phase: 'failed',
      error:
        'The model provider did not respond within the run budget (60s). Nothing was published, and this is not a clean review.',
    },
  },
}

const MIN = 60_000

function seededActivity(steps: Array<ScriptStep>, startMs: number): Review['activity'] {
  return steps.map((s, i) => ({
    id: i + 1,
    at: new Date(startMs + s.at).toISOString(),
    phase: s.phase,
    message: s.message,
    tool: s.tool,
    path: s.path,
    completed: s.completed,
    total: s.total,
  }))
}

const INCOMPLETE_DIFF = `diff --git a/src/ledger/reconcile.ts b/src/ledger/reconcile.ts
index 0a1b2c3..4d5e6f7 100644
--- a/src/ledger/reconcile.ts
+++ b/src/ledger/reconcile.ts
@@ -40,7 +40,7 @@ export function reconcile(entries: Entry[]) {
   const seen = new Set<string>()
   for (const e of entries) {
     if (seen.has(e.id)) continue
-    seen.add(e.id)
+    seen.add(e.id.toLowerCase())
     apply(e)
   }
 }
`

/** Historical runs shown when the demo opens, so the list is not empty and states are comparable. */
export function seedReviews(now: number): Array<{ review: Review; scenario: ScenarioId }> {
  const out: Array<{ review: Review; scenario: ScenarioId }> = []

  const done = (id: string, scenarioId: ScenarioId, agoMs: number, durationMs: number): Review => {
    const sc = SCENARIOS[scenarioId]
    const start = now - agoMs
    return {
      id,
      repo: sc.repo,
      pr: { ...sc.pr, number: sc.pr.number - 10 },
      phase: sc.outcome.phase,
      createdAt: new Date(start).toISOString(),
      updatedAt: new Date(start + durationMs).toISOString(),
      preview: true,
      model: 'gpt-4.1-mini',
      error: sc.outcome.error,
      result: sc.outcome.result,
      activity: seededActivity(sc.steps, start),
      diff: sc.diff,
      policy: sc.policy,
    }
  }

  out.push(
    {
      review: done('demo-seed-regression', 'regression', 22 * MIN, 28_000),
      scenario: 'regression',
    },
    { review: done('demo-seed-clean', 'clean', 3 * 60 * MIN, 24_000), scenario: 'clean' },
  )

  const start = now - 26 * 60 * MIN
  const incompleteSteps: Array<ScriptStep> = [
    { at: 0, phase: 'queued', message: 'Waiting for a free review slot' },
    { at: 1200, phase: 'preparing', message: 'Resolved merge base 5be7c10' },
    { at: 3000, phase: 'preparing', message: '212 changed files, 174 in scope' },
    { at: 4000, phase: 'preparing', message: '38 files skipped: over the per-file size limit' },
    {
      at: 6000,
      phase: 'investigating',
      message: 'Viewed diff',
      tool: 'getDiff',
      path: 'src/ledger/reconcile.ts',
      completed: 0,
      total: 14,
    },
    {
      at: 7400,
      phase: 'investigating',
      message: 'Read lines 1-80',
      tool: 'readFile',
      path: 'src/ledger/reconcile.ts',
    },
    {
      at: 8200,
      phase: 'investigating',
      message: 'Run budget reached after 8 of 14 groups',
      completed: 8,
      total: 14,
    },
    {
      at: 9000,
      phase: 'verifying',
      message: 'Checking: duplicate ids differ by case',
      completed: 0,
      total: 1,
    },
    {
      at: 12_500,
      phase: 'verifying',
      message: 'Run budget reached; 61 files not examined',
      completed: 0,
      total: 1,
    },
    { at: 13_000, phase: 'incomplete', message: 'Stopped at the run budget' },
  ]
  out.push({
    scenario: 'regression',
    review: {
      id: 'demo-seed-incomplete',
      repo: 'northwind/ledger',
      pr: {
        number: 471,
        title: 'Normalise ledger identifiers across all services',
        author: 'dev-k',
        draft: false,
        base: 'main',
        head: 'refactor/ids',
        headSha: '5be7c10e8d3a49f2c6b07a1d94e5f38b20c1d6a7',
        baseSha: '2f90a1c4d7e38b5a6091c2d4e8f70a3b15c9d6e2',
        fork: false,
        url: 'https://github.com/northwind/ledger/pull/471',
      },
      phase: 'incomplete',
      createdAt: new Date(start).toISOString(),
      updatedAt: new Date(start + 13_000).toISOString(),
      preview: true,
      model: 'gpt-4.1-mini',
      result: {
        // Synthetic: the request limit ended investigation, so later stages never ran. The
        // provider reported no token counts for this run.
        diagnostics: {
          stages: {
            investigation: { requests: 40, toolCalls: 2, inputTokens: null, outputTokens: null },
            synthesis: { requests: 0, toolCalls: 0, inputTokens: null, outputTokens: null },
            verification: { requests: 0, toolCalls: 0, inputTokens: null, outputTokens: null },
          },
          stops: [
            { stage: 'investigation', code: 'requests' },
            { stage: 'verification', code: 'budget-reserve' },
          ],
        },
        // Synthetic: 8 of 14 groups ran, and two requests had to be retried with less context.
        coverage: {
          groupsPlanned: 14,
          groupsCompleted: 8,
          filesPlanned: 174,
          filesCompleted: 113,
          changedLines: 9480,
          reviewedLines: 5120,
          contextRetries: 2,
          contextWindowTokens: 32_768,
        },
        summary:
          'Rook ran out of budget before covering most of this large change. No findings are reported, but that does not mean the change is clean.',
        walkthrough: [
          {
            path: 'src/ledger/reconcile.ts',
            description: 'Lowercases identifiers when deduplicating entries.',
          },
        ],
        findings: [],
        rejected: [],
        skipped: [
          {
            path: 'src/services/**/handlers.ts (38 files)',
            reason: 'Over the per-file size limit',
          },
          {
            path: 'src/ledger/migrations/ (61 files)',
            reason: 'Run budget reached before these were examined',
          },
        ],
        complete: false,
        usage: { inputTokens: null, outputTokens: null, toolCalls: 2 },
      },
      activity: seededActivity(incompleteSteps, start),
      diff: INCOMPLETE_DIFF,
      policy: ['AGENTS.md (root): Money values are integers in minor units.'],
    },
  })
  return out
}

/**
 * Mirrors the shape of the real publication plan (summary marker, status line, walkthrough table,
 * coverage and commit footer). Demo-only; the server renders the real one.
 */
export function buildDemoPublication(review: Review): Publication | undefined {
  const r = review.result
  if (!r) {
    return undefined
  }
  const total = r.findings.length
  let status: string
  if (!r.complete) {
    status =
      '> **Incomplete review.** Rook did not finish, so this is **not** a clean result and nothing is posted inline.'
  } else if (total === 0) {
    status =
      r.skipped.length > 0
        ? '**No issues found** in the files Rook reviewed. Some files were skipped; see coverage.'
        : '**No issues found.**'
  } else {
    status = `**${total} major finding${total === 1 ? '' : 's'}**`
  }
  const parts: Array<string> = ['<!-- rook:summary -->', '## Rook review', status, r.summary]
  if (r.walkthrough.length > 0) {
    const rows = r.walkthrough.map((w) => `| \`${w.path}\` | ${w.description} |`)
    parts.push(
      `<details>\n<summary>Walkthrough (${r.walkthrough.length} file${r.walkthrough.length === 1 ? '' : 's'})</summary>\n\n| Area | Changes |\n| --- | --- |\n${rows.join('\n')}\n\n</details>`,
    )
  }
  const coverage = r.skipped.map((x) => `- \`${x.path}\` — ${x.reason}`)
  if (r.rejected.length > 0) {
    coverage.push(
      `- ${r.rejected.length} candidate${r.rejected.length === 1 ? ' was' : 's were'} discarded during verification`,
    )
  }
  if (coverage.length > 0) {
    parts.push(`<details>\n<summary>Coverage</summary>\n\n${coverage.join('\n')}\n\n</details>`)
  }
  parts.push(
    `<sub>Reviewed commit \`${review.pr.headSha.slice(0, 7)}\` · Comment \`/rook review\` to review again.</sub>`,
  )
  return {
    body: parts.filter((part) => part !== '').join('\n\n'),
    comments: r.complete
      ? r.findings.map((f) => ({
          path: f.path,
          line: f.line,
          body: [
            `**${f.severity[0]?.toUpperCase()}${f.severity.slice(1)}** — ${f.title}`,
            f.explanation,
            f.failureScenario,
            f.suggestion
              ? `<details>\n<summary>Suggested fix (not applied)</summary>\n\n\`\`\`\n${f.suggestion}\n\`\`\`\n\n</details>`
              : '',
          ]
            .filter((part) => part !== '')
            .join('\n\n'),
        }))
      : [],
  }
}
