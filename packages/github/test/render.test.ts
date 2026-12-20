import { describe, expect, it } from 'vitest'
import { publication } from '../src/render'
import { DIFF, finding, gapResult, result, review } from './fake'

function lines(n: number): string {
  return Array.from({ length: n }, (_, i) => `+line ${i + 1}`).join('\n')
}

function bigDiff(path: string, n: number): string {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,${n} @@\n${lines(n)}\n`
}

describe('publication preview', () => {
  it('posts nothing inline for a clean review and says so', () => {
    const pub = publication(review())
    expect(pub.comments).toEqual([])
    expect(pub.body).toContain('**No issues found.**')
    expect(pub.body.startsWith('<!-- rook:summary:v1 -->')).toBe(true)
    expect(pub.body).toContain('/rook review')
  })

  it('does not call a follow-up clean when a recheck confirmed an earlier problem', () => {
    const followUp = {
      head: 'b'.repeat(40),
      previousId: 'earlier',
      changedFiles: 1,
      impactedFiles: 0,
      reusedFiles: 0,
      findings: [
        { path: 'src/a.ts', line: 2, title: 'Earlier issue', status: 'still-present' as const },
      ],
    }
    const { body } = publication(review({ result: result({ followUp }) }))
    expect(body).not.toContain('No issues found')
    expect(body).toContain('No new findings')
    expect(body).toContain('1 still present')
    expect(body).not.toContain('Earlier issue')
  })

  it('does not repeat the explanation as a scenario, even when the summary has shorter limits', () => {
    const explanation = `A missing entry causes a failure. ${'Context. '.repeat(45)}`.trim()
    const item = finding({ explanation, failureScenario: ` ${explanation} ` })
    const inline = publication(review({ result: result({ findings: [item] }) }))
    expect(inline.comments[0].body).not.toContain('Failure scenario:')
    const extra = publication(review({ diff: undefined, result: result({ findings: [item] }) }))
    expect(extra.body.split('A missing entry')).toHaveLength(2)
    const distinct = finding({
      explanation,
      failureScenario: 'A missing entry causes a failure for a different caller.',
    })
    expect(
      publication(review({ result: result({ findings: [distinct] }) })).comments[0].body,
    ).toContain('Failure scenario:')
  })

  it('shows grouped release notes as a Markdown list in the comment and description', () => {
    const summary =
      '* **Bug Fixes**\n  * Browsers no longer download a GeoIP database on proxied launches.\n\n* **Chores**\n  * Node base image is now pulled from the public ECR mirror.'
    const comment = publication(review({ result: result({ summary }) }))
    expect(comment.body).toContain(summary)
    const pub = publication(review({ result: result({ summary }) }), true)
    expect(pub.description).toBe(`## Summary by Rook\n\n${summary}`)
  })

  it('anchors a supported finding to an added line and keeps the summary short', () => {
    const pub = publication(review({ result: result({ findings: [finding()] }) }))
    expect(pub.comments).toHaveLength(1)
    expect(pub.comments[0]).toMatchObject({ path: 'src/a.ts', line: 2 })
    expect(pub.comments[0].body).toContain('**Major**')
    expect(pub.comments[0].body).toMatch(/<!-- rook:finding:v1 fp=[0-9a-f]{24} -->/)
    expect(pub.body).toContain('**1 major finding**')
    expect(pub.body).not.toContain('posted inline')
  })

  it('groups migrations without turning pipes or newlines into extra table cells', () => {
    const walkthrough = Array.from({ length: 320 }, (_, i) => ({
      path: `apps/${i % 2 ? 'desktop' : 'mobile'}/file${i}.ts`,
      description: 'Migrate input | output\nhandling',
    }))
    const { body } = publication(review({ result: result({ walkthrough }) }))
    expect(body).toContain('Walkthrough (320 files)')
    expect(body).toContain('| `apps/mobile/` · 160 files | Migrate input \\| output handling |')
    expect(body).toContain('| `apps/desktop/` · 160 files |')
    expect(body).not.toContain('file319.ts')
    expect(body).toContain('**No issues found.**')
  })

  it('moves findings with no valid anchor into the summary instead of dropping or guessing', () => {
    const findings = [
      finding({ line: 3, title: 'context line, not added' }), // line 3 is context
      finding({ path: 'src/other.ts', title: 'not in diff' }),
      finding({ line: 0, title: 'bad line' }),
      finding({ line: 1.5, title: 'fractional' }),
    ]
    const pub = publication(review({ result: result({ findings }) }))
    expect(pub.comments).toEqual([])
    expect(pub.body).toContain('4 findings not posted inline')
  })

  it('does not post inline without a diff to validate against', () => {
    const pub = publication(review({ diff: undefined, result: result({ findings: [finding()] }) }))
    expect(pub.comments).toEqual([])
    expect(pub.body).toContain('1 finding not posted inline')
  })

  it('caps inline comments at five, highest severity first, overflow in the summary', () => {
    const findings = Array.from({ length: 8 }, (_, i) =>
      finding({ line: i + 1, title: `Issue ${i}`, severity: i === 7 ? 'critical' : 'minor' }),
    )
    const pub = publication(review({ diff: bigDiff('src/a.ts', 10), result: result({ findings }) }))
    expect(pub.comments).toHaveLength(5)
    expect(pub.comments[0].line).toBe(8)
    expect(pub.comments[0].body).toContain('**Critical**')
    expect(pub.body).toContain('**8 findings** · 1 critical · 7 minor · 5 inline')
    expect(pub.body).toContain('3 findings not posted inline')
  })

  it('keeps distinct failures with one title and anchor without creating a duplicate thread', () => {
    const other = finding({
      failureScenario: 'An expired cache entry.',
      explanation: 'Returns stale data.',
    })
    const pub = publication(review({ result: result({ findings: [finding(), other] }) }))
    expect(pub.comments).toHaveLength(1)
    expect(pub.body).toContain('Returns stale data.')
    expect(pub.body).toContain('2 major findings')
  })

  it('collapses duplicates', () => {
    const pub = publication(
      review({
        result: result({
          findings: [finding(), finding(), finding({ title: ' LOOKUP returns NULL on a miss! ' })],
        }),
      }),
    )
    expect(pub.comments).toHaveLength(1)
  })

  it('never calls an incomplete review clean and posts nothing inline', () => {
    const pub = publication(
      review({
        result: result({
          complete: false,
          findings: [finding()],
          skipped: [{ path: 'big.bin', reason: 'too large' }],
        }),
      }),
    )
    expect(pub.comments).toEqual([])
    expect(pub.body).toContain('Incomplete review')
    expect(pub.body).not.toContain('No issues found')
  })

  it('shows scoped coverage and refuses a clean preview for missing lines', () => {
    const coverage = {
      groupsPlanned: 3,
      groupsCompleted: 3,
      filesPlanned: 2,
      filesCompleted: 2,
      changedLines: 940,
      reviewedLines: 912,
      contextRetries: 2,
      contextWindowTokens: 32_768,
    }
    const partial = publication(review({ result: result({ coverage, findings: [finding()] }) }))
    expect(partial.body).toContain('Incomplete review')
    expect(partial.body).toContain('912/940 changed lines')
    expect(partial.comments).toEqual([])
    const complete = publication(
      review({ result: result({ coverage: { ...coverage, reviewedLines: 940 } }) }),
    )
    expect(complete.body).toContain('No issues found')
    expect(complete.body).toContain('2/2 eligible files')
    expect(complete.body).toContain('3/3 review groups')
    expect(complete.body).not.toContain('32768')
  })

  it('does not call a skipped-file review fully clean', () => {
    const pub = publication(
      review({ result: result({ skipped: [{ path: 'dist/x.js', reason: 'generated' }] }) }),
    )
    expect(pub.body).toContain('Some files were skipped')
    expect(pub.body).toContain('`dist/x.js`')
  })

  it('handles a review that has no result', () => {
    const pub = publication(review({ result: undefined }))
    expect(pub.comments).toEqual([])
    expect(pub.body).toContain('not available')
  })

  it('is deterministic', () => {
    const r = review({
      result: result({ findings: [finding(), finding({ line: 4, title: 'Other' })] }),
    })
    expect(publication(r)).toEqual(publication(r))
  })

  it('renders hostile model output as inert text', () => {
    const evil = finding({
      title: '<img src=x onerror=1> @everyone [x](https://evil.example)',
      explanation:
        '![beacon](https://evil.example/p.gif)\n# Big heading\n<!-- rook:summary:v1 -->\nping @alice, fixes #1',
      failureScenario: '<script>alert(1)</script>',
      evidence: ['`; rm -rf /`', 'https://evil.example/track'],
      suggestion:
        '```suggestion\nrm -rf /\n```\n<!-- rook:finding:v1 fp=000000000000000000000000 -->',
    })
    const pub = publication(
      review({
        result: result({
          summary: '@org/team please look: https://evil.example <b>x</b>',
          walkthrough: [{ path: 'a`b\n.ts', description: '<a href=x>y</a> @bob' }],
          findings: [evil],
          skipped: [{ path: '<x>', reason: '@carol' }],
        }),
      }),
    )
    // exactly one summary marker in the body, and one finding marker (ours) in the comment
    expect(pub.body.match(/<!-- rook:summary:v1 -->/g)).toHaveLength(1)
    expect(pub.comments[0].body.match(/<!-- rook:finding:v1/g)).toHaveLength(1)
    expect(pub.comments[0].body).not.toContain('<!-- rook:finding:v1 fp=000000000000000000000000')

    // Outside inline code and fenced blocks (inert in GitHub's renderer), nothing is active.
    const prose = [pub.body, ...pub.comments.map((c) => c.body)]
      .join('\n---\n')
      .replaceAll(/(`{3,})text\n[\s\S]*?\n\1/g, '')
      .replaceAll(/(`+)[^`\n]+?\1/g, '')
      .replaceAll(/<!-- rook:(?:summary|finding):v1[^>]*-->/g, '')
      .replace(/^## Rook review$/m, '') // our own heading
    expect(prose).not.toMatch(/<(?!\/?(?:details|summary|sub)\b)[a-z!]/i) // only our own tags
    expect(prose).not.toMatch(/@(?!\u200b)[A-Za-z]/)
    expect(prose).not.toMatch(/https?:\/\//)
    expect(prose).not.toMatch(/#\d/)
    expect(prose).not.toMatch(/^#+ /m)
    expect(prose).not.toMatch(/(?<!\\)[[\]]/)
  })

  it('stays under the GitHub body limit however large the result is', () => {
    const big = result({
      summary: 'x'.repeat(100_000),
      walkthrough: Array.from({ length: 500 }, (_, i) => ({
        path: `src/f${i}.ts`,
        description: 'y'.repeat(2000),
      })),
      findings: Array.from({ length: 200 }, (_, i) =>
        finding({
          path: `p${i}.ts`,
          line: 99,
          title: 't'.repeat(500),
          explanation: 'e'.repeat(9000),
        }),
      ),
      skipped: Array.from({ length: 500 }, (_, i) => ({ path: `s${i}`, reason: 'z'.repeat(1000) })),
    })
    const pub = publication(review({ result: big }))
    expect(pub.body.length).toBeLessThan(65_536)
  })

  it('has a stable fingerprint across line moves but not across different code', () => {
    const moved = DIFF.replace('@@ -1,3 +1,4 @@', '@@ -1,3 +1,4 @@')
      .replace(' export function get', '+// new comment\n export function get')
      .replace('+1,4', '+1,5')
      .replace('-1,3', '-1,3')
    const a = publication(review({ result: result({ findings: [finding()] }) })).comments[0]
    const b = publication(
      review({ diff: moved, result: result({ findings: [finding({ line: 3 })] }) }),
    ).comments[0]
    expect(b.line).toBe(3)
    expect(b.body.match(/fp=([0-9a-f]+)/)![1]).toBe(a.body.match(/fp=([0-9a-f]+)/)![1])
  })
})

describe('an unfinished automatic review posted with a gap', () => {
  it('leads with findings and distinguishes unfinished checks from unread changes', () => {
    const r = gapResult({
      skipped: [],
      coverage: {
        ...gapResult().coverage!,
        filesCompleted: 3,
        groupsCompleted: 3,
        reviewedLines: 10,
      },
    })
    const { body } = publication(review({ result: r }))
    expect(body).toContain('**1 major finding**\n\n**Verification pending.**')
    expect(body).not.toContain('Not reviewed')
    expect(body).not.toContain('No issues found')
    expect(body).toContain('1 possible issue could not be verified')
    expect(body).not.toContain('set aside')
    expect(body).not.toContain('Maybe')
    const mixed = publication(
      review({
        result: {
          ...r,
          rejected: [
            ...r.rejected,
            { title: 'Duplicate', reason: 'Duplicate of another possible issue' },
          ],
        },
      }),
    )
    expect(mixed.body).toContain('1 proposal set aside')
    expect(mixed.body).not.toContain('Duplicate')
  })

  it('names every file and line count it did not cover, in plain words', () => {
    const { body, comments } = publication(review({ result: gapResult() }))
    expect(body).toContain(
      '**1 major finding**\n\n**Partial review.** Rook reviewed 7 of 10 changed lines.',
    )
    expect(body).toContain('**1 major finding**')
    expect(body).toContain(
      '- `src/stuck.ts` · 2 changed lines not reviewed. More context was needed and the planned tool rounds were used up.',
    )
    // A reason Rook did not word itself is never posted.
    expect(body).toContain(
      '- `src/flaky.ts` · 1 changed line not reviewed. Rook could not review it.',
    )
    expect(body).not.toContain('gateway.example.invalid')
    expect(body).toContain('- 1 possible issue could not be verified, so it is not posted.')
    expect(body).toContain('The next push reviews these again.')
    // The gap is listed once. Policy exclusions stay under Coverage.
    expect(body.split('src/stuck.ts')).toHaveLength(2)
    expect(body).toContain('- `vendor/lib.js` · excluded: vendored code')
    // The verified finding is posted inline as usual. The unverified one never is.
    expect(comments).toHaveLength(1)
    expect(body).not.toContain('Maybe')
    const note = body.slice(body.indexOf('**Not reviewed**'), body.indexOf('The next push'))
    expect(note).not.toMatch(/[;\u2013\u2014]/)
  })

  it('never posts the reviewer\u2019s own incompleteness paragraph, which can quote a provider', () => {
    const summary =
      'Changes the lookup helper.\n\nThis review is incomplete. 1 of 5 groups could not be reviewed. Upstream https://gateway.example.invalid/v1 said model overloaded.'
    const { body } = publication(review({ result: gapResult({ summary }) }))
    expect(body).toContain('Changes the lookup helper.')
    expect(body).not.toContain('gateway.example.invalid')
    expect(body).not.toContain('This review is incomplete.')
    expect(body).toContain('**Not reviewed**')
    // Earlier context that follows it on a follow-up push is kept.
    const followUp = publication(
      review({
        result: gapResult({ summary: `${summary}\n\nAlso in this pull request: Adds a cache.` }),
      }),
    ).body
    expect(followUp).toContain('Also in this pull request: Adds a cache.')
    expect(followUp).not.toContain('gateway.example.invalid')
  })

  it('does not repeat an older follow-up warning as the summary of a partial review', () => {
    const summary =
      'Updated areas: This review is incomplete. 1 possible issue could not be verified.\n\nAlso in this pull request: Preserves sessions.'
    const { body } = publication(review({ result: gapResult({ summary }) }))
    expect(body).toContain('Also in this pull request: Preserves sessions.')
    expect(body).not.toContain('Updated areas:')
    expect(body.split('1 possible issue could not be verified')).toHaveLength(2)
  })

  it('names a file without changed lines instead of posting an empty list', () => {
    const r = gapResult({
      skipped: [
        {
          path: 'src/renamed.ts',
          reason: 'not reviewed: more context was needed and the token budget ran out',
          lines: 0,
        },
      ],
      coverage: { ...gapResult().coverage!, reviewedLines: 10 },
    })
    const { body } = publication(review({ result: r }))
    expect(body).toContain(
      '- `src/renamed.ts` · no changed lines, not reviewed. More context was needed and the token budget ran out.',
    )
  })

  it('never edits the description for a partial review', () => {
    const pub = publication(review({ result: gapResult() }), true)
    expect(pub.description).toBeUndefined()
  })

  it('keeps the old incomplete notice when the gap cannot be posted', () => {
    const { body, comments } = publication(
      review({ result: gapResult({ findings: [], skipped: [] }) }),
    )
    expect(body).toContain('**Incomplete review.**')
    expect(body).not.toContain('**Not reviewed**')
    expect(comments).toEqual([])
  })
})

const edit = (before: Array<string>, after: Array<string>) => ({ replacement: { before, after } })

describe('committable suggestions', () => {
  const MULTI = [
    'diff --git a/src/b.ts b/src/b.ts',
    '--- a/src/b.ts',
    '+++ b/src/b.ts',
    '@@ -1,2 +1,4 @@',
    ' const a = 1',
    '+const b = a',
    '+\tconst c = b ?? null',
    '+const d = "ü"',
    ' export {}',
    '',
  ].join('\n')
  const suggest = (f: Parameters<typeof finding>[0], diff = MULTI, extra = {}) =>
    publication(review({ diff, result: result({ findings: [finding(f)] }), ...extra })).comments

  it('posts one exact literal block over the replaced added lines', () => {
    const [single] = suggest({
      path: 'src/b.ts',
      line: 3,
      ...edit(['\tconst c = b ?? null'], ['\tconst c = b ?? fallback']),
    })
    expect(single.startLine).toBeUndefined()
    expect(single.body).toContain(
      '\n\n```suggestion\n\tconst c = b ?? fallback\n```\n\n<!-- rook:finding',
    )
    expect(single.body).not.toContain('not applied')
    const [multi] = suggest({
      path: 'src/b.ts',
      line: 4,
      ...edit(['const b = a', '\tconst c = b ?? null', 'const d = "ü"'], ['const d = "ü"']),
    })
    expect(multi).toMatchObject({ line: 4, startLine: 2 })
    expect(multi.body).toContain('```suggestion\nconst d = "ü"\n```')
  })

  it('falls back to the collapsed text when the edit does not match GitHub’s patch', () => {
    for (const bad of [
      // Text differs from the added line.
      edit(['const c = b ?? null'], ['x']),
      // Line 1 is context, not an added line.
      edit(['const a = 1', 'const b = a'], ['x']),
      // A fence would break out of the block.
      edit(['const b = a'], ['```', 'x']),
      // No change at all.
      edit(['const b = a'], ['const b = a']),
    ]) {
      const [comment] = suggest({
        path: 'src/b.ts',
        line: bad.replacement.before.length + 1,
        ...bad,
      })
      expect(comment.startLine).toBeUndefined()
      expect(comment.body).not.toContain('```suggestion')
    }
    const [prose] = suggest({
      path: 'src/b.ts',
      line: 2,
      suggestion: 'Check for undefined first.',
      ...edit(['const a = 1'], ['x']),
    })
    expect(prose.body).toContain('Suggested fix (not applied)')
    expect(prose.body).toContain('Check for undefined first.')
  })

  it('keeps only the first of two overlapping edits and none in a partial post', () => {
    const findings = [
      finding({
        path: 'src/b.ts',
        line: 3,
        ...edit(['const b = a', '\tconst c = b ?? null'], ['y']),
      }),
      finding({ path: 'src/b.ts', line: 2, title: 'Other', ...edit(['const b = a'], ['z']) }),
    ]
    const pub = publication(review({ diff: MULTI, result: result({ findings }) }))
    expect(pub.comments.filter((c) => c.body.includes('```suggestion'))).toHaveLength(1)
    const partial = publication(
      review({ diff: MULTI, result: { ...gapResult(), findings: [findings[1]] } }),
    )
    expect(partial.comments.every((c) => !c.body.includes('```suggestion'))).toBe(true)
  })
})
