import {
  earlierConcern,
  hasCompleteCoverage,
  hasSeparateScenario,
  proposalGroups,
  verificationPending,
} from '@rook/core'
import type { Progress, ProviderCheck, ReviewResult } from '@rook/core'

const ZERO_WIDTH_SPACE = String.fromCharCode(0x20_0b)

const SEVERITY = { critical: 'Critical', major: 'Major', minor: 'Minor' } as const

/** Neutralize characters that would turn model text into active Markdown/HTML or mentions. */
const safe = (text: string) =>
  text
    .replaceAll(/[<>]/g, (c) => (c === '<' ? '&lt;' : '&gt;'))
    .replaceAll(/@(?=\w)/g, `@${ZERO_WIDTH_SPACE}`)

const quoteBlock = (text: string) =>
  safe(text)
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n')

export const renderMarkdown = (
  result: ReviewResult,
  meta: { base: string; head: string; model: string; comparing?: boolean },
) => {
  const out: Array<string> = []
  const pending = verificationPending(result)
  const complete = hasCompleteCoverage(result)
  out.push(
    `# Rook review`,
    `${meta.base} → ${meta.head} · model \`${meta.model}\` · ${complete ? 'complete' : pending ? '**verification pending**' : '**incomplete**'}`,
    safe(result.summary),
  )
  if (result.findings.length === 0) {
    if (complete) {
      out.push(
        result.followUp?.findings.some(earlierConcern)
          ? '**No new findings.** Earlier concerns still need review.'
          : meta.comparing
            ? '**No new findings.** Earlier findings were excluded from this comparison.'
            : '**No issues found.**',
      )
    } else {
      out.push(
        pending
          ? '**No confirmed findings yet.**'
          : '**No verified issues, but the review is incomplete.**',
      )
    }
  } else {
    out.push(`## Findings (${result.findings.length})`)
    for (const f of result.findings) {
      out.push(
        `### ${SEVERITY[f.severity]}: ${safe(f.title)}\n\`${f.path}:${f.line}\``,
        safe(f.explanation),
      )
      if (hasSeparateScenario(f)) {
        out.push(`**Failure scenario:** ${safe(f.failureScenario)}`)
      }
      if (f.evidence.length > 0) {
        out.push(['**Evidence:**', ...f.evidence.map((e) => `- ${safe(e)}`)].join('\n'))
      }
      if (f.suggestion) {
        out.push(`**Suggestion:**\n${quoteBlock(f.suggestion)}`)
      }
    }
  }
  if (result.walkthrough.length > 0) {
    out.push(
      [
        '## Walkthrough',
        ...result.walkthrough.map((w) => `- \`${w.path}\`: ${safe(w.description)}`),
      ].join('\n'),
    )
  }
  if (result.coverage) {
    const c = result.coverage
    out.push(
      '## Coverage',
      `${c.groupsCompleted}/${c.groupsPlanned} review groups · ${c.filesCompleted}/${c.filesPlanned} eligible files · ${c.reviewedLines}/${c.changedLines} changed lines`,
      `Context window: ${c.contextWindowTokens} tokens per request · ${c.contextRetries} context retries`,
    )
  }
  if (result.skipped.length > 0) {
    out.push(
      ['## Not reviewed', ...result.skipped.map((s) => `- \`${s.path}\`: ${safe(s.reason)}`)].join(
        '\n',
      ),
    )
  }
  const proposals = proposalGroups(result)
  for (const [title, items] of [
    ['Verification pending', proposals.pending],
    ['Set aside', proposals.setAside],
  ] as const) {
    if (items.length) {
      out.push(
        [`## ${title}`, ...items.map((r) => `- ${safe(r.title)}: ${safe(r.reason)}`)].join('\n'),
      )
    }
  }
  if (result.diagnostics) {
    const { stages, stops } = result.diagnostics
    const rows = Object.entries(stages)
      .filter(([, stage]) => stage.requests || stage.toolCalls)
      .map(
        ([name, stage]) =>
          `| ${name} | ${stage.requests} | ${stage.toolCalls} | ${stage.inputTokens ?? (stage.reported?.inputTokens ? `≥${stage.reported.inputTokens}` : 'unknown')} | ${stage.outputTokens ?? (stage.reported?.outputTokens ? `≥${stage.reported.outputTokens}` : 'unknown')} |`,
      )
    if (rows.length) {
      out.push(
        [
          '| Stage | Requests | Tools | Input tokens | Output tokens |',
          '| --- | ---: | ---: | ---: | ---: |',
          ...rows,
        ].join('\n'),
      )
    }
    if (stops.length) {
      out.push(`Stopped: ${stops.map(({ stage, code }) => `${stage} (${code})`).join(', ')}`)
    }
  }
  const u = result.usage
  const tokens = u.reported
    ? `at least ${u.reported.inputTokens} input tokens and ${u.reported.outputTokens} output tokens (${u.reported.missingRequests} ${u.reported.missingRequests === 1 ? 'request' : 'requests'} did not report usage)`
    : `${u.inputTokens ?? 'unknown'} input tokens, ${u.outputTokens ?? 'unknown'} output tokens`
  out.push(`---\nUsage: ${tokens}, ${u.toolCalls} tool calls.`)
  return `${out.join('\n\n')}\n`
}

export const renderProgress = (p: Progress) => {
  const count = p.total !== undefined ? ` [${p.completed ?? 0}/${p.total}]` : ''
  return `[${p.phase}]${count} ${p.message}`
}

export const renderChecks = (checks: Array<ProviderCheck>) =>
  checks
    .map((c) => `${c.ok ? 'ok  ' : 'FAIL'}  ${c.name}${c.detail ? ` — ${c.detail}` : ''}`)
    .join('\n')
