import { createHash } from 'node:crypto'
import { groupWalkthrough, hasCompleteCoverage } from '@rook/core'
import type { Finding, Publication, Review } from '@rook/core'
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
  body: string
  fingerprint: string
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

function commentBody(finding: Finding, fp: string): string {
  const parts = [`**${label(finding)}** · ${inlineText(finding.title, 120, false)}`]
  parts.push(inlineText(finding.explanation, 1500))
  if (finding.failureScenario.trim() !== '') {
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
  if (finding.suggestion && finding.suggestion.trim() !== '') {
    parts.push(
      `<details>\n<summary>Suggested fix (not applied)</summary>\n\n${fenced(finding.suggestion, 1500)}\n\n</details>`,
    )
  }
  parts.push(`<!-- rook:finding:v1 fp=${fp} -->`)
  return parts.filter((part) => part !== '').join('\n\n')
}

function listedFinding(finding: Finding): string {
  const where =
    Number.isInteger(finding.line) && finding.line > 0
      ? `${finding.path}:${finding.line}`
      : finding.path
  const head = `- **${label(finding)}** · ${codeSpan(where, 200)} — ${inlineText(finding.title, 120, false)}`
  const why = inlineText(finding.explanation, 400, false)
  return why === '' ? head : `${head}\n  ${why}`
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
  },
  layout: Layout,
): string {
  const result = review.result
  const parts: Array<string> = [SUMMARY_MARKER, '## Rook review', state.status]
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
    const lines: Array<string> = []
    const coverage = result.coverage
    if (
      review.series?.previousId &&
      hasCompleteCoverage(result) &&
      review.series.completedFiles === review.series.totalFiles
    ) {
      lines.push(
        `- ${review.series.completedFiles}/${review.series.totalFiles} eligible files · ${review.series.reviewedLines} changed lines reviewed across ${review.series.pass} passes`,
      )
    } else if (coverage && (coverage.groupsPlanned > 1 || !hasCompleteCoverage(result))) {
      lines.push(
        `- ${coverage.filesCompleted}/${coverage.filesPlanned} eligible files · ${coverage.reviewedLines}/${coverage.changedLines} changed lines · ${coverage.groupsCompleted}/${coverage.groupsPlanned} review groups`,
      )
    }
    for (const skipped of result.skipped.slice(0, MAX_SKIPPED)) {
      lines.push(`- ${codeSpan(skipped.path, 200)} — ${inlineText(skipped.reason, 160, false)}`)
    }
    if (result.skipped.length > MAX_SKIPPED) {
      lines.push(`- … and ${result.skipped.length - MAX_SKIPPED} more`)
    }
    if (result.rejected.length > 0) {
      lines.push(
        `- ${result.rejected.length} possible issue${result.rejected.length === 1 ? ' was' : 's were'} set aside during verification`,
      )
    }
    if (lines.length > 0) {
      parts.push(`<details>\n<summary>Coverage</summary>\n\n${lines.join('\n')}\n\n</details>`)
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
      const key = `${finding.path}\0${finding.line}\0${normalize(finding.title)}`
      if (seen.has(key)) {
        return false
      }
      seen.add(key)
      return true
    })

  const comments: Array<InlineComment> = []
  const extra: Array<Finding> = []
  const fingerprints = new Set<string>()
  const inlineFindings: Array<Finding> = []
  for (const finding of findings) {
    const lineText = complete ? anchor(finding.path, finding.line) : undefined
    if (lineText === undefined || comments.length >= maxInline) {
      extra.push(finding)
      continue
    }
    const fp = fingerprint(finding.path, finding.title, lineText)
    if (fingerprints.has(fp)) {
      continue
    }
    fingerprints.add(fp)
    inlineFindings.push(finding)
    comments.push({
      path: finding.path,
      line: finding.line,
      body: commentBody(finding, fp),
      fingerprint: fp,
    })
  }

  const total = comments.length + extra.length
  let status: string
  if (!complete) {
    status =
      '> **Incomplete review.** Rook did not finish, so this is **not** a clean result and no inline comments were posted.'
  } else if (total === 0) {
    status =
      result.skipped.length > 0
        ? '**No issues found** in the files Rook reviewed. Some files were skipped, as listed under Coverage.'
        : '**No issues found.**'
  } else {
    // A summary can be previewed, or written before the batched review succeeds.
    const inline = comments.length > 0 && extra.length > 0 ? ` · ${comments.length} inline` : ''
    const breakdown = ['critical', 'major', 'minor'].flatMap((severity) => {
      const count = [...inlineFindings, ...extra].filter(
        (finding) => finding.severity === severity,
      ).length
      return count ? [`${count} ${severity}`] : []
    })
    status =
      breakdown.length === 1
        ? `**${breakdown[0]} finding${total === 1 ? '' : 's'}**${inline}`
        : `**${total} findings** · ${breakdown.join(' · ')}${inline}`
  }

  if (complete && result.followUp) {
    const { findings, reusedFiles } = result.followUp
    const count = (key: (typeof findings)[number]['status']) =>
      findings.filter((f) => f.status === key).length
    const open = count('unconfirmed') + count('outdated')
    if (!total && open) {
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
  const text = summaryText(result.summary, 1200)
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
  const state = { status, summary: description ? '' : summary, extra }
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
    comments: complete ? comments : [],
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
    comments: rendered.comments.map(({ path, line, body }) => ({ path, line, body })),
  }
}
