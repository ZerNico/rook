import { describe, expect, it } from 'vitest'
import {
  buildPolicy,
  chatAutoReply,
  automaticRules,
  branchMatcher,
  defaultBudget,
  exclusionReason,
  explainPolicyLines,
  guidanceFor,
  ignoredByDescription,
  policyFiles,
  skippedBy,
  skipRulesError,
} from '../src/policy'
import { summaryInstructions } from '../src/prompts'

const v2 = `language: de-DE
reviews:
  profile: chill
  auto_review:
    enabled: true
    drafts: false
  path_filters:
    - "src/**"
    - "!**/generated/**"
    - ".github/**"
  path_instructions:
    - path: "src/api/**"
      instructions: "Validate every input."
`
const v3 = `version: 3
language: de-DE
reviews:
  behavior:
    profile: chill
    path_filters:
      - "!**/generated/**"
      - "src/**"
      - ".github/**"
  auto_review:
    enabled: true
    drafts: false
`
const v3Doc = `---
id: api-input
name: API input
paths:
  - "src/api/**"
---
Validate every input.
`

const probe = [
  'src/a.ts',
  'SRC/B.TS',
  'src/generated/x.ts',
  'src/Generated/y.ts',
  'docs/readme.md',
  '.github/workflows/ci.yml',
  'src/.hidden.ts',
]

describe('CodeRabbit adapter', () => {
  it('uses the actual default branch, CodeRabbit patterns and exact label gates', () => {
    const pr = {
      base: 'trunk',
      defaultBranch: 'trunk',
      author: 'alice',
      title: 'fix',
      labels: ['ready'],
    }
    expect(automaticRules()(pr)).toBe(true)
    expect(automaticRules()({ ...pr, base: 'main' })).toBe(false)
    expect(automaticRules()({ ...pr, defaultBranch: undefined })).toBe(false)
    for (const version of [2, 3]) {
      const config = `version: ${version}\nreviews:\n  auto_review:\n    base_branches: ["^release/.*$", staging]\n    labels: [ready, urgent, "!blocked"]`
      const rules = automaticRules(config)
      expect(buildPolicy(new Map([['.coderabbit.yaml', config]])).warnings).toEqual([])
      expect(rules(pr)).toBe(true)
      expect(rules({ ...pr, base: 'release/1' })).toBe(true)
      expect(rules({ ...pr, base: 'pre-release/1' })).toBe(false)
      expect(rules({ ...pr, base: 'pre-staging', labels: ['urgent'] })).toBe(true)
      expect(rules({ ...pr, labels: ['Ready'] })).toBe(false)
      expect(rules({ ...pr, labels: ['ready', 'blocked'] })).toBe(false)
      expect(rules({ ...pr, labels: undefined })).toBe(false)
      expect(rules({ ...pr, base: 'staging' }, branchMatcher([]))).toBe(false)
      expect(rules({ ...pr, base: 'dev' }, branchMatcher(['.*']))).toBe(true)
    }
    expect(branchMatcher(['a', '['])).toBeUndefined()
    expect(branchMatcher(['(?=unsafe)'])).toBeUndefined()
    expect(automaticRules('reviews: {auto_review: {enabled: false, labels: [ready]}}')(pr)).toBe(
      false,
    )
    const ignored = automaticRules(
      'reviews: {auto_review: {ignore_usernames: [alice], ignore_title_keywords: [WIP, "[skip]"]}}',
    )
    expect(ignored(pr)).toBe(false)
    expect(ignored({ ...pr, author: 'Alice', title: 'Wiped files' })).toBe(true)
    expect(ignored({ ...pr, author: 'Bob', title: 'wip: ticket' })).toBe(false)
    expect(ignored({ ...pr, author: 'Bob', title: 'title[skip]' })).toBe(false)
  })

  it('matches operator skip rules like the CodeRabbit lists and validates them', () => {
    const rules = { authors: ['github-actions[bot]'], titleKeywords: ['WIP', '[skip]'] }
    expect(skippedBy({ author: 'github-actions[bot]', title: 'x' }, rules)).toBe('author')
    expect(skippedBy({ author: 'GitHub-Actions[bot]', title: 'x' }, rules)).toBeUndefined()
    expect(skippedBy({ author: 'a', title: 'wip: idea' }, rules)).toBe('title')
    expect(skippedBy({ author: 'a', title: 'Wiped files' }, rules)).toBeUndefined()
    expect(skippedBy({ author: 'a', title: 'title[skip]' }, rules)).toBe('title')
    expect(skippedBy({ author: 'a', title: 'x' }, {})).toBeUndefined()
    expect(skipRulesError(rules)).toBeUndefined()
    expect(skipRulesError({ authors: ['two words'] })).toMatch(/without spaces/)
    expect(skipRulesError({ titleKeywords: [' padded'] })).toMatch(/one line/)
    expect(
      skipRulesError({ titleKeywords: Array.from({ length: 101 }, (_, i) => `k${i}`) }),
    ).toMatch(/at most 100/)
  })

  it('skips automatic reviews when the description says @rook ignore, outside code', () => {
    const pr = { base: 'main', defaultBranch: 'main', author: 'bob', title: 'Change' }
    const rules = automaticRules()
    for (const description of [
      'Fixes the login.\n\n@rook ignore',
      '@coderabbitai ignore\r\nmore text',
      '  @CodeRabbitAI   IGNORE  ',
    ]) {
      expect(ignoredByDescription(description)).toBe(true)
      expect(rules({ ...pr, description })).toBe(false)
    }
    for (const description of [
      undefined,
      '',
      'Please do not @rook ignore this.',
      '@rook ignored',
      '```\n@rook ignore\n```',
      '~~~~md\n@coderabbitai ignore\n~~~\n~~~~',
      '    @rook ignore',
      '@octocat ignore',
    ]) {
      expect(ignoredByDescription(description)).toBe(false)
      expect(rules({ ...pr, description })).toBe(true)
    }
    // A closing fence ends the code block, so a later command counts again.
    expect(ignoredByDescription('```\ncode\n```\n@rook ignore')).toBe(true)
  })

  it.each([2, 3])(
    'reviews a PR with automatic reviews off when the description has the keyword (V%i)',
    (version) => {
      const config = `version: ${version}\nreviews:\n  auto_review:\n    enabled: false\n    description_keyword: "@review-me"`
      const pr = { base: 'main', defaultBranch: 'main', author: 'bob', title: 'Change' }
      const rules = automaticRules(config)
      expect(rules(pr)).toBe(false)
      expect(rules({ ...pr, description: 'Context.\n\nPlease @review-me now' })).toBe(true)
      // Case-sensitive, and the ignore command still wins.
      expect(rules({ ...pr, description: '@REVIEW-ME' })).toBe(false)
      expect(rules({ ...pr, description: '@review-me\n@rook ignore' })).toBe(false)
      // Without the switch turned off the keyword changes nothing.
      expect(
        automaticRules(`version: ${version}\nreviews:\n  auto_review:\n    description_keyword: x`)(
          pr,
        ),
      ).toBe(true)
      const policy = buildPolicy(new Map([['.coderabbit.yaml', config]]))
      expect(policy.warnings).toEqual([])
      expect(policy.settings.find((s) => s.key === 'descriptionKeyword')?.value).toBe('@review-me')
    },
  )

  it('treats equivalent V2 and V3 configurations the same way', () => {
    const p2 = buildPolicy(new Map([['.coderabbit.yaml', v2]]))
    const p3 = buildPolicy(
      new Map([
        ['.coderabbit.yaml', v3],
        ['.coderabbit/instructions/api.md', v3Doc],
      ]),
    )
    for (const p of [p2, p3]) {
      expect(p.errors).toEqual([])
      expect(p.warnings).toEqual([])
    }
    const access = (p: typeof p2) => probe.map((path) => exclusionReason(p, path) === undefined)
    // Exclusions win regardless of order, matching is case-insensitive, dotfiles are included, and
    // includes form an allowlist.
    expect(access(p2)).toEqual([true, true, false, false, false, true, true])
    expect(access(p3)).toEqual(access(p2))
    const settings = (p: typeof p2) => Object.fromEntries(p.settings.map((s) => [s.key, s.value]))
    expect(settings(p2)).toEqual({
      language: 'de-DE',
      profile: 'chill',
      autoReview: 'true',
      drafts: 'false',
    })
    expect(settings(p3)).toEqual(settings(p2))
    expect(guidanceFor(p2, 'src/api/user.ts').map((g) => g.text)).toEqual(['Validate every input.'])
    expect(guidanceFor(p3, 'src/api/user.ts').map((g) => g.text)).toEqual(['Validate every input.'])
    expect(guidanceFor(p3, 'src/web/page.ts')).toEqual([])
  })

  it.each([
    ['reviews:\n  high_level_summary: false', 'off'],
    ['reviews:\n  high_level_summary_in_walkthrough: true', 'walkthrough'],
    [
      'reviews:\n  high_level_summary: true\n  high_level_summary_in_walkthrough: false',
      'description',
    ],
    ['version: 3\nreviews:\n  output:\n    summary:\n      placement: description', 'description'],
    ['version: 3\nreviews:\n  output:\n    summary:\n      placement: walkthrough', 'walkthrough'],
    ['version: 3\nreviews:\n  output:\n    summary:\n      placement: off', 'off'],
  ])('supports trusted CodeRabbit summary placement: %s', (yaml, value) => {
    const policy = buildPolicy(new Map([['.coderabbit.yml', yaml]]))
    expect(policy.settings).toContainEqual(
      expect.objectContaining({ key: 'summaryPlacement', value }),
    )
    expect(policy.warnings).toEqual([])
  })
  it.each([
    ['reviews:\n  high_level_summary_placeholder: "@acme summary"', '@acme summary'],
    [
      'version: 3\nreviews:\n  output:\n    summary:\n      placeholder: "@acme summary"',
      '@acme summary',
    ],
    [
      'reviews:\n  high_level_summary_in_walkthrough: true\n  high_level_summary_placeholder: x',
      '',
    ],
    ['version: 3\nreviews:\n  output:\n    summary:\n      placement: walkthrough', ''],
  ])('reads the trusted summary placeholder: %s', (yaml, value) => {
    const policy = buildPolicy(new Map([['.coderabbit.yaml', yaml]]))
    expect(policy.settings.findLast((s) => s.key === 'summaryPlaceholder')?.value).toBe(value)
    expect(policy.warnings).toEqual([])
  })
  it('keeps the default placeholder when the summary is merely off', () => {
    const policy = buildPolicy(
      new Map([['.coderabbit.yaml', 'reviews:\n  high_level_summary: false']]),
    )
    expect(policy.settings.some((s) => s.key === 'summaryPlaceholder')).toBe(false)
  })
  it('ignores a placeholder that is not one short line', () => {
    const policy = buildPolicy(
      new Map([['.coderabbit.yaml', 'reviews:\n  high_level_summary_placeholder: 3']]),
    )
    expect(policy.settings.some((s) => s.key === 'summaryPlaceholder')).toBe(false)
    expect(policy.warnings[0]).toContain('high_level_summary_placeholder')
  })
  it.each([
    'reviews:\n  high_level_summary_instructions: Lead with user impact.',
    'version: 3\nreviews:\n  output:\n    summary:\n      instructions: Lead with user impact.',
  ])('passes trusted summary instructions to the model: %s', (yaml) => {
    const policy = buildPolicy(new Map([['.coderabbit.yaml', yaml]]))
    expect(policy.warnings).toEqual([])
    const text = summaryInstructions({ policy })
    expect(text).toContain('Summary instructions (trusted, from the target branch)')
    expect(text).toContain('never change the review rules')
    expect(text.endsWith('Lead with user impact.')).toBe(true)
  })
  it('bounds summary instructions and warns about what was left out', () => {
    const long = buildPolicy(
      new Map([
        ['.coderabbit.yaml', `reviews:\n  high_level_summary_instructions: ${'a'.repeat(2500)}`],
      ]),
    )
    expect(long.settings.find((s) => s.key === 'summaryInstructions')?.value).toHaveLength(2000)
    expect(long.warnings[0]).toContain('cut to its first 2000 characters')
    const wrong = buildPolicy(
      new Map([['.coderabbit.yaml', 'reviews:\n  high_level_summary_instructions: [a]']]),
    )
    expect(summaryInstructions({ policy: wrong })).toBe('')
    expect(wrong.warnings[0]).toContain('expected text')
  })
  it('keeps malformed placement directives out of the PR description', () => {
    const policy = buildPolicy(
      new Map([['.coderabbit.yaml', 'reviews:\n  high_level_summary_in_walkthrough: "false"']]),
    )
    expect(policy.settings).toContainEqual(
      expect.objectContaining({ key: 'summaryPlacement', value: 'walkthrough' }),
    )
    expect(policy.warnings[0]).toContain('true or false')
  })

  it('selects .yaml over .yml and reports ignored settings', () => {
    const p = buildPolicy(
      new Map([
        [
          '.coderabbit.yaml',
          'reviews:\n  poem: true\n  profile: loud\nchat:\n  auto_reply: false\n  art: true\n',
        ],
        ['.coderabbit.yml', 'reviews:\n  path_filters: ["!**"]\n'],
      ]),
    )
    expect(p.errors).toEqual([])
    expect(p.warnings).toEqual([
      '.coderabbit.yml ignored because .coderabbit.yaml takes precedence',
      '.coderabbit.yaml (CodeRabbit V2): ignored reviews.profile="loud" (expected chill | assertive | quiet)',
      '.coderabbit.yaml (CodeRabbit V2): ignored unsupported setting reviews.poem',
      '.coderabbit.yaml (CodeRabbit V2): ignored unsupported setting chat.art',
    ])
    expect(p.settings).toContainEqual({
      key: 'chatAutoReply',
      value: 'false',
      source: '.coderabbit.yaml (CodeRabbit V2) chat.auto_reply',
    })
  })

  it('answers replies without a mention unless chat.auto_reply is false', () => {
    expect(chatAutoReply(undefined)).toBe(true)
    expect(chatAutoReply('reviews:\n  profile: chill\n')).toBe(true)
    expect(chatAutoReply('chat:\n  auto_reply: true\n')).toBe(true)
    expect(chatAutoReply('chat:\n  auto_reply: false\n')).toBe(false)
    expect(chatAutoReply('version: 3\nchat:\n  auto_reply: false\n')).toBe(false)
    expect(chatAutoReply('reviews:\n  chat:\n    auto_reply: false\n')).toBe(false)
    // A file Rook can't read means mentions only.
    expect(chatAutoReply('chat: [\n')).toBe(false)
  })

  it('blocks on anything that would change file access ambiguously', () => {
    const cases: Array<[string, RegExp]> = [
      ['version: "3"\n', /unsupported version "3"/],
      ['version: 4\n', /unsupported version 4/],
      ['reviews: [\n', /cannot parse YAML/],
      ['reviews:\n  path_filters: "!dist/**"\n', /must be a list/],
      ['reviews:\n  path_filters: ["", 3]\n', /invalid pattern/],
      ['version: 3\nreviews:\n  path_filters: ["!x/**"]\n', /does not apply to this version/],
      ['a: 1\na: 2\n', /cannot parse YAML/],
    ]
    for (const [yaml, error] of cases) {
      const p = buildPolicy(new Map([['.coderabbit.yaml', yaml]]))
      expect(p.errors.join('\n'), yaml).toMatch(error)
    }
  })

  it('excludes both Bun lock formats by default, but not unrelated names', () => {
    const defaults = buildPolicy(new Map())
    for (const name of ['bun.lock', 'web/bun.lock', 'web/bun.lockb']) {
      expect(exclusionReason(defaults, name)).toMatch(/lock file/)
    }
    expect(exclusionReason(defaults, 'src/bun.lock.ts')).toBeUndefined()
    const enabled = buildPolicy(
      new Map([['.coderabbit.yaml', 'reviews:\n  path_filters: ["**/bun.lock"]\n']]),
    )
    expect(exclusionReason(enabled, 'web/bun.lock')).toBeUndefined()
    expect(exclusionReason(enabled, 'web/bun.lockb')).toMatch(/lock file/)
  })

  it('re-includes a default exclusion only on an exact match', () => {
    const exact = buildPolicy(
      new Map([['.coderabbit.yaml', 'reviews:\n  path_filters: ["**/dist/**"]\n']]),
    )
    expect(exclusionReason(exact, 'pkg/dist/a.js')).toBeUndefined()
    expect(exclusionReason(exact, 'src/a.ts')).toBeUndefined()
    const narrower = buildPolicy(
      new Map([['.coderabbit.yaml', 'reviews:\n  path_filters: ["pkg/dist/**"]\n']]),
    )
    expect(exclusionReason(narrower, 'pkg/dist/a.js')).toMatch(/generated/)
    expect(exclusionReason(narrower, 'src/a.ts')).toMatch(/not matched by any include/)
  })

  it('never lets repository configuration re-include secrets', () => {
    const p = buildPolicy(
      new Map([
        ['.coderabbit.yaml', 'reviews:\n  path_filters: ["**/.env", "**/*.pem"]\n'],
        ['.rook.yaml', 'include: ["**/.env"]\n'],
      ]),
    )
    expect(exclusionReason(p, '.env')).toMatch(/secret/)
    expect(exclusionReason(p, 'certs/PROD.PEM')).toMatch(/secret/)
  })

  it('reads V3 instruction documents with scope and exclusions relative to their directory', () => {
    const doc = `---\nid: svc\npaths: ["src/**"]\nexclude: ["**/*.test.ts"]\n---\nUse the service logger.\n`
    const p = buildPolicy(
      new Map([
        ['services/api/.coderabbit/instructions/logging.md', doc],
        ['.coderabbit/instructions/bad.md', '---\nid: x\nglobs: ["**"]\n---\nnope\n'],
        ['.coderabbit/instructions/off.md', '---\nid: off\nenabled: false\n---\noff\n'],
      ]),
    )
    expect(guidanceFor(p, 'services/api/src/a.ts').map((g) => g.text)).toEqual([
      'Use the service logger.',
    ])
    expect(guidanceFor(p, 'services/api/src/a.test.ts')).toEqual([])
    expect(guidanceFor(p, 'src/a.ts')).toEqual([])
    expect(p.warnings).toEqual([
      '.coderabbit/instructions/bad.md: ignored instruction document with unknown fields globs',
    ])
  })
})

describe('.rook.yaml and scoped guidance', () => {
  it('can only reduce budgets and rejects unknown keys', () => {
    const p = buildPolicy(
      new Map([
        [
          '.rook.yaml',
          'budget:\n  maxToolCalls: 10\n  maxRequests: 1000\nexclude: ["fixtures/**"]\nfoo: 1\n',
        ],
      ]),
    )
    expect(p.budget.maxToolCalls).toBe(10)
    expect(p.budget.maxRequests).toBe(defaultBudget.maxRequests)
    expect(p.warnings).toEqual([
      '.rook.yaml: ignored budget.maxRequests=1000 because repositories can only lower budgets',
    ])
    expect(p.errors).toEqual(['.rook.yaml: unknown key foo'])
    expect(exclusionReason(p, 'fixtures/a.json')).toMatch(/\.rook\.yaml/)
  })

  it('scopes AGENTS.md, REVIEW.md and CLAUDE.md to their directory and deduplicates', () => {
    const files = policyFiles([
      'AGENTS.md',
      'pkg/a/CLAUDE.md',
      'pkg/a/REVIEW.md',
      'pkg/b/AGENTS.md',
      'node_modules/x/AGENTS.md',
      'README.md',
      '.coderabbit/instructions/README.md',
    ])
    expect(files).toEqual([
      'AGENTS.md',
      'pkg/a/CLAUDE.md',
      'pkg/a/REVIEW.md',
      'pkg/b/AGENTS.md',
      'node_modules/x/AGENTS.md',
    ])
    const p = buildPolicy(
      new Map([
        ['AGENTS.md', 'Root rule.'],
        ['pkg/a/CLAUDE.md', 'Root rule.'],
        ['pkg/a/REVIEW.md', 'A rule.'],
        ['pkg/b/AGENTS.md', 'B rule.'],
        ['node_modules/x/AGENTS.md', 'Vendored rule.'],
      ]),
    )
    expect(guidanceFor(p, 'pkg/a/x.ts').map((g) => [g.source, g.text])).toEqual([
      ['pkg/a/CLAUDE.md', 'Root rule.'],
      ['pkg/a/REVIEW.md', 'A rule.'],
    ])
    expect(guidanceFor(p, 'pkg/b/x.ts').map((g) => g.text)).toEqual(['B rule.'])
    expect(guidanceFor(p, 'other.ts').map((g) => g.text)).toEqual([])
    expect(p.guidance.some((g) => g.text === 'Vendored rule.')).toBe(false)
  })

  it('explains the effective policy with provenance', () => {
    const p = buildPolicy(new Map([['.coderabbit.yaml', v2]]))
    const lines = explainPolicyLines(p, 'src/generated/x.ts')
    expect(lines).toContain(
      '  exclude **/generated/**  [.coderabbit.yaml (CodeRabbit V2) reviews.path_filters]',
    )
    expect(lines.at(-1)).toBe(
      'path src/generated/x.ts: excluded: excluded by path filter (**/generated/** from .coderabbit.yaml (CodeRabbit V2) reviews.path_filters)',
    )
  })
})
