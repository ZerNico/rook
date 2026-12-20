// A second look is not another coverage group. Keep the original file objects
// and translate each new, local file number back to its original group.
import type { ReviewStopCode } from '@rook/core'
import { renderFile } from './diff'
import type { FileDiff } from './diff'
import type { EntryNeed, Investigation } from './prompts'
import type { ReviewGroup } from './planner'
import { MAX_READ_LOG } from './tools'

/** Result of one conversation, shared by initial assessments and gap recovery. */
export interface Investigated {
  checked?: ReadonlySet<number>
  stopped: ReviewStopCode | undefined
  /** What ended the conversation while entries were still open. */
  cause?: ReviewStopCode
  /** Open entries and what each still needs, by original entry number. */
  needs?: ReadonlyMap<number, EntryNeed | undefined>
  /** Entries whose dependencies could not be read, by original entry number. */
  blocked?: ReadonlySet<number>
  /** Compact descriptions of earlier reads that returned code. */
  reads?: ReadonlyArray<string>
  final: Investigation
}

export interface CheckedGroup<P extends ReviewGroup> extends Investigated {
  part: P
}

export interface LostGroup<P extends ReviewGroup> {
  part: P
  /** Rook's own wording. It can end up in the summary and on the pull request. */
  reason: string
  /** Raw provider or model text, for the private workspace only. Never posted. */
  detail?: string
  code: ReviewStopCode
  error?: unknown
  retry?: 'tool' | 'response'
}

type Target<P extends ReviewGroup> = {
  part: P
  checked: Set<number>
  result?: CheckedGroup<P>
  failure?: LostGroup<P>
}

export interface RetryBatch<P extends ReviewGroup> {
  target: Target<P>
  files: Array<FileDiff>
  ids: Array<number>
}

/** Each pending entry appears at most once. Interleave original groups so that
 * one broken response cannot use the entire retry allowance. Don't split a
 * slice again here: a retry must be able to certify the same original entry. */
export function recoveryBatches<P extends ReviewGroup>(
  done: ReadonlyArray<CheckedGroup<P>>,
  failed: ReadonlyArray<LostGroup<P>>,
  maxBytes: number,
  maxEntries: number,
) {
  const targets: Array<Target<P>> = []
  for (const failure of failed) {
    if (failure.retry) {
      targets.push({ part: failure.part, failure, checked: new Set() })
    }
  }
  for (const result of done) {
    if (
      (result.stopped === 'needs-context' && result.cause !== 'provider') ||
      result.stopped === 'invalid-output' ||
      result.stopped === 'output'
    ) {
      targets.push({ part: result.part, checked: new Set(result.checked), result })
    }
  }
  const waves: Array<Array<RetryBatch<P>>> = []
  for (const target of targets) {
    const cap = Math.max(1, Math.min(4, maxEntries, Math.ceil(target.part.files.length / 2)))
    let wave = 0,
      bytes = 0
    let batch: RetryBatch<P> | undefined
    for (const [index, file] of target.part.files.entries()) {
      if (target.checked.has(index + 1) || target.result?.blocked?.has(index + 1)) {
        continue
      }
      const cost = Buffer.byteLength(renderFile(file, 1)) + 2
      if (!batch || batch.files.length >= cap || bytes + cost > maxBytes) {
        batch = { target, files: [], ids: [] }
        const row = waves[wave] ?? []
        row.push(batch)
        waves[wave++] = row
        bytes = 0
      }
      batch.files.push(file)
      batch.ids.push(index + 1)
      bytes += cost
    }
  }
  return waves.flat()
}

/** Extended assessments share a report accumulator. Recovery uses a new one. */
export const mergeInvestigation = (
  prior: Investigation | undefined,
  next: Investigation,
): Investigation =>
  prior
    ? {
        summary: [...new Set([prior.summary, next.summary].filter(Boolean))].join('\n'),
        notes: [...(prior.notes ?? []), ...(next.notes ?? [])],
        walkthrough: [...prior.walkthrough, ...next.walkthrough],
        candidates:
          prior.candidates === next.candidates
            ? next.candidates
            : [...prior.candidates, ...next.candidates],
      }
    : next

/** Merge new evidence without dropping earlier candidates or repeating already
 * credited work. Preserve gaps, including when a later hunk succeeded first. */
export function mergeRecovery<P extends ReviewGroup>(
  batch: RetryBatch<P>,
  answer: Investigated,
  done: Array<CheckedGroup<P>>,
  failed: Array<LostGroup<P>>,
) {
  const { target, ids } = batch
  const old = target.result
  const needs = new Map(old?.needs)
  const blocked = new Set(old?.blocked)
  let recovered = 0
  for (const [i, id] of ids.entries()) {
    if (!answer.stopped || answer.checked?.has(i + 1)) {
      target.checked.add(id)
      needs.delete(id)
      blocked.delete(id)
      recovered++
    } else if (answer.blocked?.has(i + 1)) {
      needs.delete(id)
      blocked.add(id)
    } else if (answer.needs?.has(i + 1)) {
      blocked.delete(id)
      needs.set(id, answer.needs.get(i + 1))
    }
  }
  const complete = target.checked.size === target.part.files.length
  const final = mergeInvestigation(old?.final, answer.final)
  if (!old && !recovered && !final.candidates.length) {
    return 0
  }
  const cause = complete
    ? undefined
    : (answer.cause ??
      (answer.stopped && answer.stopped !== 'needs-context' ? answer.stopped : old?.cause))
  const result: CheckedGroup<P> = {
    part: target.part,
    checked: target.checked,
    final,
    stopped: complete ? undefined : 'needs-context',
    ...(cause ? { cause } : null),
    ...(complete
      ? null
      : {
          needs,
          blocked,
          reads: [...(old?.reads ?? []), ...(answer.reads ?? [])].slice(0, MAX_READ_LOG),
        }),
  }
  if (old) {
    done[done.indexOf(old)] = result
  } else if (target.failure) {
    failed.splice(failed.indexOf(target.failure), 1)
    done.push(result)
  }
  target.result = result
  return recovered
}
