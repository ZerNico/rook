import { createHash } from 'node:crypto'
import {
  checkReplacement,
  earlierConcern,
  groupWalkthrough,
  hasCompleteCoverage,
  hasSeparateScenario,
  proposalGroups,
  publishableGap,
  verificationPending,
  withoutCoverageWarning,
} from '@rook/core'
import type { CoverageGap, Finding, Publication, Replacement, Review } from '@rook/core'
import { parseUnifiedDiff } from './diff'
import type { DiffIndex } from './diff'
import { codeSpan, fenced, inlineText, summaryText, truncate } from './markdown'

export const SUMMARY_MARKER = '<!-- rook:summary:v1 -->'
// Markers are only recognized where our own templates put them (summary and review markers
// first, finding marker last), and only on comments written by Rook's bot user.
export const SUMMARY_MARKER_RE = /^\s*<!-- rook:summary:v1 -->/
export const REVIEW_MARKER_RE =
  /^\s*<!-- rook:review:v1 run=([0-9A-Za-z_-]{1,64}) sha=([0-9a-f]{40}) -->/
export const FINDING_MARKER_RE = /<!-- rook:finding:v1 fp=([0-9a-f]{24}) -->\s*$/

export const MAX_INLINE_COMMENTS = 5
const MAX_BODY_CHARS = 60_000
const MAX_SKIPPED = 20
const MAX_EXTRA = 15

/** Returns the added line's text when (path, line) is a RIGHT-side added line of the PR diff. */
export type AnchorLookup = (path: string, line: number) => string | undefined

export interface InlineComment {
  path: string
  line: number
  /** First line of a multi-line committable suggestion. */
  startLine?: number
  body: string
  fingerprint: string
  /** Older threads used the site alone. Reuse those only for the same scenario. */
  legacyFingerprint: string
  /** For comparing old bot comments only, never sent to GitHub. */
  legacyBody?: string
  /** The finding's title, so a later push can find this thread again. */
  title: string
}

/** Always accepted in a PR description, in addition to the trusted CodeRabbit placeholder. */
export const ROOK_PLACEHOLDER = '@rook summary'
const DEFAULT_PLACEHOLDER = '@coderabbitai summary'

export interface Rendered {
  description?: string
  /** Write the description section only where the author left a placeholder. */
  descriptionAtPlaceholder?: boolean
  /** Placeholder lines the section may replace, from trusted policy plus `@rook summary`. */
  placeholders?: Array<string>
  body: string
  comments: Array<InlineComment>
}

const SEVERITY_RANK: Record<string, number> = { critical: 0, major: 1, minor: 2 }
const SEVERITY_LABEL: Record<string, string> = {
  critical: 'Critical',
  major: 'Major',
  minor: 'Minor',
}

function rank(finding: Finding): number {
  return SEVERITY_RANK[finding.severity] ?? 3
}

function label(finding: Finding): string {
  return SEVERITY_LABEL[finding.severity] ?? 'Minor'
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** Stable identity for a finding: path + normalized title + the changed line's text (not its number). */
export function fingerprint(path: string, title: string, lineText: string): string {
  return createHash('sha256')
    .update(`${path}\0${normalize(title)}\0${lineText.trim().replaceAll(/\s+/g, ' ')}`)
    .digest('hex')
    .slice(0, 24)
}

/** A review/run id is untrusted input to a marker: keep it to a safe alphabet or hash it. */
export function markerId(id: string): string {
  return /^[0-9A-Za-z_-]{1,64}$/.test(id)
    ? id
    : `h${createHash('sha256').update(id).digest('hex').slice(0, 32)}`
}

export function reviewMarker(review: Review): string {
  return `<!-- rook:review:v1 run=${markerId(review.id)} sha=${review.pr.headSha} -->`
}

export function reviewBody(review: Review, count: number): string {
  return `${reviewMarker(review)}\nRook left ${count} inline comment${count === 1 ? '' : 's'}. The summary comment has the full picture.`
}

/** Exactly what GitHub needs for a committable suggestion. Never trimmed or truncated. */
function suggestionBlock(edit: Replacement): string {
  return `\`\`\`suggestion\n${edit.after.join('\n')}\n\`\`\``
}

function commentBody(
  finding: Finding,
  fp: string,
  edit?: Replacement,
  showScenario = hasSeparateScenario(finding),
): string {
  const parts = [`**${label(finding)}** · ${inlineText(finding.title, 120, false)}`]
  parts.push(inlineText(finding.explanation, 1500))
  if (showScenario) {
    parts.push(`**Failure scenario:** ${inlineText(finding.failureScenario, 1000)}`)
  }
  const evidence = finding.evidence
    .slice(0, 4)
    .map((item) => codeSpan(item, 200))
    .filter((item) => item !== '')
  if (evidence.length > 0) {
    parts.push(
      `<details>\n<summary>Evidence</summary>\n\n${evidence.map((item) => `- ${item}`).join('\n')}\n\n</details>`,
    )
  }
  const fallback = checkReplacement(finding.replacement)
  if (edit) {
    parts.push(suggestionBlock(edit))
  } else if (finding.suggestion && finding.suggestion.trim() !== '') {
    parts.push(
      `<details>\n<summary>Suggested fix (not applied)</summary>\n\n${fenced(finding.suggestion, 1500)}\n\n</details>`,
    )
  } else if (fallback) {
    parts.push(
      `<details>\n<summary>Suggested fix (not applied)</summary>\n\n${fenced(fallback.after.join('\n'), 1500)}\n\n</details>`,
    )
  }
  parts.push(`<!-- rook:finding:v1 fp=${fp} -->`)
  return parts.filter((part) => part !== '').join('\n\n')
}

const MAX_GAP_FILES = 30
const count = (n: number) => n.toLocaleString('en-US')
const lines = (n: number) => `${count(n)} changed line${n === 1 ? '' : 's'}`

/**
 * Reviewer reasons that are Rook's own wording and safe to post. Anything else (a provider error,
 * for example) is summarized, so nothing from a model or endpoint reaches the pull request.
 */
const POSTED_REASONS = [
  /^more context was needed and [a-z ,]+$/,
  /^stopped early because [a-z ,]+$/,
  /^the code it needs could not be read$/,
  /^a changed line was longer than the source line limit$/,
  /^request or token budget exhausted before review started$/,
  /^the time limit was reached before review started$/,
  /^the model sent invalid tool arguments$/,
  /^it does not fit the context window[a-z ,]*$/,
  /^a single line or file header is too large for the context window$/,
]

function gapReason(reason: string): string {
  const plain = reason.replace(/^(?:partly|not) reviewed: /, '').trim()
  const known = POSTED_REASONS.some((re) => re.test(plain)) ? plain : 'Rook could not review it'
  return `${known[0]?.toUpperCase() ?? ''}${known.slice(1)}.`
}

/** The visible note of a review posted with a gap: exactly what was not covered and why. */
function gapNote(gap: CoverageGap): string {
  const rows = gap.files
    .slice(0, MAX_GAP_FILES)
    .map(
      (f) =>
        `- ${codeSpan(f.path, 200)} · ${f.lines ? `${lines(f.lines)} not reviewed` : 'no changed lines, not reviewed'}. ${gapReason(f.reason)}`,
    )
  if (gap.files.length > MAX_GAP_FILES) {
    const rest = gap.files.slice(MAX_GAP_FILES)
    rows.push(
      `- ${rest.length} more files · ${lines(rest.reduce((n, f) => n + f.lines, 0))} not reviewed.`,
    )
  }
  if (gap.unverified > 0) {
    rows.push(
      `- ${gap.unverified} possible issue${gap.unverified === 1 ? '' : 's'} could not be verified, so ${gap.unverified === 1 ? 'it is' : 'they are'} not posted.`,
    )
  }
  if (!gap.files.length) {
    return rows.join('\n')
  }
  return `**Not reviewed**\n\n${rows.join('\n')}\n\nThe next push reviews these again.`
}

function listedFinding(finding: Finding): string {
  const where =
    Number.isInteger(finding.line) && finding.line > 0
      ? `${finding.path}:${finding.line}`
      : finding.path
  const head = `- **${label(finding)}** · ${codeSpan(where, 200)} — ${inlineText(finding.title, 120, false)}`
  const why = inlineText(finding.explanation, 400, false)
  const scenario = hasSeparateScenario(finding)
    ? inlineText(finding.failureScenario, 300, false)
    : ''
  return [head, why, scenario !== why ? scenario : ''].filter(Boolean).join('\n  ')
}

// In GFM even a pipe inside an inline code span separates table cells unless escaped.
function tableCell(text: string): string {
  return text.replaceAll(/\\*\|/g, (match) => (match.length % 2 === 0 ? match : `\\${match}`))
}

interface Layout {
  walkthrough: boolean
  extra: number
  coverage: boolean
}

function compose(
  review: Review,
  state: {
    status: string
    summary: string
    extra: Array<Finding>
    gap?: CoverageGap
  },
  layout: Layout,
): string {
  const result = review.result
  const parts: Array<string> = [SUMMARY_MARKER, '## Rook review', state.status]
  if (state.gap) {
    parts.push(gapNote(state.gap))
  }
  if (state.summary !== '') {
    parts.push(state.summary)
  }

  if (result && layout.walkthrough && result.walkthrough.length > 0) {
    const groups = groupWalkthrough(result.walkthrough)
    const count = groups.reduce((sum, group) => sum + group.files.length, 0)
    const rows = groups.map(({ label, files, highlights, extraDescriptions }) => {
      const area = files.length === 1 ? files[0].path : label
      const size = files.length > 1 ? ` · ${files.length} files` : ''
      const descriptions = highlights.map((text) => inlineText(text, 220, false)).join(' · ')
      const more = extraDescriptions ? ` · ${extraDescriptions} more changes` : ''
      return `| ${tableCell(codeSpan(area, 200))}${size} | ${tableCell(descriptions)}${more} |`
    })
    parts.push(
      `<details>\n<summary>Walkthrough (${count} file${count === 1 ? '' : 's'})</summary>\n\n| Area | Changes |\n| --- | --- |\n${rows.join('\n')}\n\n</details>`,
    )
  }

  if (layout.extra > 0 && state.extra.length > 0) {
    const shown = state.extra.slice(0, layout.extra)
    const lines = shown.map(listedFinding)
    if (state.extra.length > shown.length) {
      lines.push(`- … and ${state.extra.length - shown.length} more`)
    }
    parts.push(
      `<details open>\n<summary>${state.extra.length} finding${state.extra.length === 1 ? '' : 's'} not posted inline</summary>\n\n${lines.join('\n')}\n\n</details>`,
    )
  }

  if (result && layout.coverage) {
    const rows: Array<string> = []
    const coverage = result.coverage
    if (
      review.series?.previousId &&
      hasCompleteCoverage(result) &&
      review.series.completedFiles === review.series.totalFiles
    ) {
      rows.push(
        `- ${review.series.completedFiles}/${review.series.totalFiles} eligible files · ${review.series.reviewedLines} changed lines reviewed across ${review.series.pass} passes`,
      )
    } else if (coverage && (coverage.groupsPlanned > 1 || !hasCompleteCoverage(result))) {
      rows.push(
        `- ${coverage.filesCompleted}/${coverage.filesPlanned} eligible files · ${coverage.reviewedLines}/${coverage.changedLines} changed lines · ${coverage.groupsCompleted}/${coverage.groupsPlanned} review groups`,
      )
    }
    // A posted gap is listed above, in Rook's own words.
    const skipped = state.gap ? result.skipped.filter((s) => s.lines === undefined) : result.skipped
    for (const entry of skipped.slice(0, MAX_SKIPPED)) {
      rows.push(`- ${codeSpan(entry.path, 200)} · ${inlineText(entry.reason, 160, false)}`)
    }
    if (skipped.length > MAX_SKIPPED) {
      rows.push(`- … and ${skipped.length - MAX_SKIPPED} more`)
    }
    const { setAside } = proposalGroups(result)
    if (setAside.length > 0) {
      rows.push(`- ${setAside.length} proposal${setAside.length === 1 ? '' : 's'} set aside`)
    }
    if (rows.length > 0) {
      parts.push(`<details>\n<summary>Coverage</summary>\n\n${rows.join('\n')}\n\n</details>`)
    }
  }

  const sha = /^[0-9a-f]{40}$/.test(review.pr.headSha) ? review.pr.headSha.slice(0, 7) : 'unknown'
  parts.push(`<sub>Reviewed commit \`${sha}\` · Comment \`/rook review\` to review again.</sub>`)
  return parts.join('\n\n')
}

/**
 * Derive the exact summary Markdown and the inline comments from a review result. Pure and
 * deterministic: the same review and anchors always give the same output.
 */
export function render(
  review: Review,
  anchor: AnchorLookup,
  maxInline = MAX_INLINE_COMMENTS,
  descriptionSummary = false,
): Rendered {
  const result = review.result
  if (!result) {
    const body = compose(
      review,
      { status: 'The review result is not available yet.', summary: '', extra: [] },
      {
        walkthrough: false,
        extra: 0,
        coverage: false,
      },
    )
    return { body, comments: [] }
  }

  const complete = hasCompleteCoverage(result)
  // An unfinished automatic review may still be posted with a note on what it did not cover.
  const gap = complete ? undefined : publishableGap(result)
  const anchored = complete || gap !== undefined
  const seen = new Set<string>()
  const findings = [...result.findings]
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        a.path.localeCompare(b.path) ||
        a.line - b.line ||
        a.title.localeCompare(b.title),
    )
    .filter((finding) => {
      const key = JSON.stringify([
        finding.path,
        finding.line,
        normalize(finding.title),
        finding.failureScenario,
      ])
      if (seen.has(key)) {
        return false
      }
      seen.add(key)
      return true
    })

  const comments: Array<InlineComment> = []
  const extra: Array<Finding> = []
  // Series results arrive in pass order. The first owner of a GitHub thread
  // must not change when a higher severity sibling arrives in a later pass.
  // The publisher skips previously posted fingerprints after rendering.
  const owners = new Map<string, Finding>()
  if (anchored) {
    for (const finding of result.findings) {
      const line = anchor(finding.path, finding.line)
      if (line !== undefined) {
        const key = fingerprint(finding.path, finding.title, line)
        if (!owners.has(key)) {
          owners.set(key, finding)
        }
      }
    }
  }
  const inlineFindings: Array<Finding> = []
  const edited: Array<{ path: string; start: number; end: number }> = []
  // A committable suggestion only for a complete review, and only when GitHub's own patch has
  // exactly the replaced lines as consecutive added lines. Overlapping edits keep the first.
  const nativeEdit = (finding: Finding): Replacement | undefined => {
    const edit = complete ? checkReplacement(finding.replacement) : undefined
    if (!edit) {
      return undefined
    }
    const start = finding.line - edit.before.length + 1
    if (
      start < 1 ||
      edit.before.some((text, i) => anchor(finding.path, start + i) !== text) ||
      edited.some((r) => r.path === finding.path && r.start <= finding.line && start <= r.end)
    ) {
      return undefined
    }
    edited.push({ path: finding.path, start, end: finding.line })
    return edit
  }
  for (const finding of findings) {
    const lineText = anchored ? anchor(finding.path, finding.line) : undefined
    if (lineText === undefined || comments.length >= maxInline) {
      extra.push(finding)
      continue
    }
    const legacyFingerprint = fingerprint(finding.path, finding.title, lineText)
    const owner = owners.get(legacyFingerprint)
    if (owner?.line !== finding.line || owner.failureScenario !== finding.failureScenario) {
      extra.push(finding)
      continue
    }
    // A surviving sibling can own the site on a later push. It must not
    // inherit a different failure's published or resolved thread.
    const fp = createHash('sha256')
      .update(`${legacyFingerprint}\0${finding.failureScenario.trim()}`)
      .digest('hex')
      .slice(0, 24)
    inlineFindings.push(finding)
    const edit = nativeEdit(finding)
    const start = edit ? finding.line - edit.before.length + 1 : finding.line
    comments.push({
      path: finding.path,
      line: finding.line,
      ...(start < finding.line ? { startLine: start } : null),
      body: commentBody(finding, fp, edit),
      ...(finding.failureScenario.trim() && !hasSeparateScenario(finding)
        ? { legacyBody: commentBody(finding, fp, edit, true) }
        : null),
      fingerprint: fp,
      legacyFingerprint,
      title: finding.title,
    })
  }

  const total = comments.length + extra.length
  const breakdown = ['critical', 'major', 'minor'].flatMap((severity) => {
    const n = [...inlineFindings, ...extra].filter(
      (finding) => finding.severity === severity,
    ).length
    return n ? [`${n} ${severity}`] : []
  })
  const inline = comments.length > 0 && extra.length > 0 ? ` · ${comments.length} inline` : ''
  const tally =
    breakdown.length === 1
      ? `**${breakdown[0]} finding${total === 1 ? '' : 's'}**${inline}`
      : `**${total} findings** · ${breakdown.join(' · ')}${inline}`
  let status: string
  if (gap) {
    const note = verificationPending(result)
      ? '**Verification pending.** Rook reviewed all changed lines.'
      : `**Partial review.** Rook reviewed ${count(gap.reviewedLines)} of ${lines(gap.changedLines)}.`
    status = total ? `${tally}\n\n${note}` : note
  } else if (!complete) {
    status =
      '> **Incomplete review.** Rook did not finish, so this is **not** a clean result and no inline comments were posted.'
  } else if (total === 0) {
    status =
      result.skipped.length > 0
        ? '**No issues found** in the files Rook reviewed. Some files were skipped, as listed under Coverage.'
        : '**No issues found.**'
  } else {
    // A summary can be previewed, or written before the batched review succeeds.
    status = tally
  }

  if (complete && result.followUp) {
    const { findings, reusedFiles } = result.followUp
    const count = (key: (typeof findings)[number]['status']) =>
      findings.filter((f) => f.status === key).length
    const open = count('unconfirmed') + count('outdated')
    if (!total && findings.some(earlierConcern)) {
      status = '**No new findings.** Earlier concerns still need review.'
    }
    const changes = [
      count('still-present') ? `${count('still-present')} still present` : '',
      count('addressed') ? `${count('addressed')} addressed` : '',
      open ? `${open} not confirmed resolved` : '',
      reusedFiles
        ? `${reusedFiles} unchanged ${reusedFiles === 1 ? 'file' : 'files'} carried forward`
        : '',
    ].filter(Boolean)
    if (changes.length) {
      status += `\n\nSince the previous review: ${changes.join(' · ')}.`
    }
  }

  // Target-branch YAML may disable the summary or keep it in the walkthrough.
  // It can never authorize an edit to the author's description by itself.
  // A posted gap names what was missed in Rook's own words. Drop the reviewer's incompleteness
  // paragraph, which repeats it and may describe an error in more detail than belongs on GitHub.
  const text = summaryText(gap ? withoutCoverageWarning(result.summary) : result.summary, 1200)
  const summary = result.summaryPlacement === 'off' ? '' : text
  // Older results without a recorded placeholder keep the defaults, but never revive an off summary.
  const placeholders = [
    ...new Set([
      ROOK_PLACEHOLDER,
      ...(result.summaryPlaceholder !== undefined
        ? result.summaryPlaceholder
          ? [result.summaryPlaceholder]
          : []
        : result.summaryPlacement === 'off'
          ? []
          : [DEFAULT_PLACEHOLDER]),
    ]),
  ]
  // CodeRabbit semantics: a placeholder still asks for the summary when it is off, unless the
  // summary belongs in the walkthrough. Only the operator's consent allows any description edit.
  const atPlaceholder =
    result.summaryPlacement === 'off' && Boolean(result.summaryPlaceholder) && Boolean(text)
  const description =
    descriptionSummary &&
    result.summaryPlacement !== 'walkthrough' &&
    complete &&
    (summary || atPlaceholder) &&
    !review.pr.draft &&
    !review.pr.fork
      ? `## Summary by Rook\n\n${text}`
      : undefined
  const state = { status, summary: description ? '' : summary, extra, ...(gap ? { gap } : null) }
  const layouts: Array<Layout> = [
    { walkthrough: true, extra: MAX_EXTRA, coverage: true },
    { walkthrough: false, extra: MAX_EXTRA, coverage: true },
    { walkthrough: false, extra: 5, coverage: false },
  ]
  let body = ''
  for (const layout of layouts) {
    body = compose(review, state, layout)
    if (body.length <= MAX_BODY_CHARS) {
      break
    }
  }
  if (body.length > MAX_BODY_CHARS) {
    body = `${truncate(body, MAX_BODY_CHARS - 40)}\n\n_(truncated)_`
  }

  return {
    body,
    comments: anchored ? comments : [],
    ...(description
      ? {
          description,
          placeholders,
          ...(atPlaceholder ? { descriptionAtPlaceholder: true } : null),
        }
      : null),
  }
}

export function anchorsFromIndex(index: DiffIndex): AnchorLookup {
  return (path, line) => index.get(path)?.get(line)
}

/** The preview: validated against the review's own diff (when present), without any GitHub access. */
export function publication(review: Review, descriptionSummary = false): Publication {
  const anchor = review.diff ? anchorsFromIndex(parseUnifiedDiff(review.diff)) : () => undefined
  const rendered = render(review, anchor, MAX_INLINE_COMMENTS, descriptionSummary)
  return {
    body: rendered.body,
    ...(rendered.description ? { description: rendered.description } : null),
    ...(rendered.descriptionAtPlaceholder ? { descriptionAtPlaceholder: true } : null),
    comments: rendered.comments.map(({ path, line, startLine, body }) => ({
      path,
      line,
      ...(startLine === undefined ? null : { startLine }),
      body,
    })),
  }
}
