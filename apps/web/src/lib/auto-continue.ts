import type { Review } from '@rook/core'
import { formatCount } from './format'
import { isActive } from './review'

/** Matches `CreatePreview.maxTotalTokens` in @rook/api. The operator types the number; no default. */
export const MIN_TOTAL_TOKENS = 1000
export const MAX_TOTAL_TOKENS = 20_000_000

/** Strict whole-number parse of the typed total budget. Commas and spaces are tolerated as grouping. */
export function parseTotalTokens(text: string): { value: number } | { error: string } {
  const cleaned = text.trim().replaceAll(/[,\s_]/g, '')
  if (!cleaned) {
    return { error: 'Enter the most tokens this review may use in total.' }
  }
  if (!/^\d+$/.test(cleaned)) {
    return { error: 'Use a whole number.' }
  }
  const value = Number(cleaned)
  if (!Number.isSafeInteger(value) || value < MIN_TOTAL_TOKENS || value > MAX_TOTAL_TOKENS) {
    return {
      error: `Enter ${MIN_TOTAL_TOKENS.toLocaleString('en-US')}–${MAX_TOTAL_TOKENS.toLocaleString('en-US')} tokens.`,
    }
  }
  return { value }
}

/** One pass never runs past the total, so the smaller number is the one in force. */
export function effectivePassLimit(total: number, perPass: number | undefined) {
  return perPass === undefined ? undefined : Math.min(total, perPass)
}

type AutoContinue = NonNullable<Review['autoContinue']>

export interface AutoContinueModel {
  status: AutoContinue['status']
  /** Short heading for the state. */
  label: string
  /** One sentence on what happens next, or why it stopped. Never claims a clean review. */
  detail: string
  used: string
  max: string
  /** Provider did not report usage for some request, so the spend shown is not a total. */
  spendKnown: boolean
  /** Reported spend at or above the budget. */
  reached: boolean
  /** Rook may still start another pass by itself. */
  running: boolean
}

const STATUS: Record<AutoContinue['status'], { label: string; detail: string }> = {
  active: {
    label: 'Continuing automatically',
    detail: 'Rook starts another private pass while changes remain and the budget allows.',
  },
  complete: {
    label: 'Review complete',
    detail: 'Every pass the series needed ran. Nothing further will start.',
  },
  limit: {
    label: 'Automatic limit reached',
    detail:
      'The token allowance or 32-pass limit stopped further work. This is not a clean result.',
  },
  stalled: {
    label: 'Cannot continue automatically',
    detail: 'No progress or no usable checkpoint remained. This is not a clean result.',
  },
  unknown: {
    label: 'Stopped: usage not reported',
    detail:
      'The provider did not report token usage, so the budget could not be enforced. This is not a clean result.',
  },
  stopped: {
    label: 'Stopped',
    detail: 'Nothing further will start automatically.',
  },
}

export function autoContinueModel(review: Pick<Review, 'autoContinue'>) {
  const a = review.autoContinue
  if (!a) {
    return undefined
  }
  return {
    status: a.status,
    ...STATUS[a.status],
    used: formatCount(a.usedTokens),
    max: formatCount(a.maxTotalTokens),
    spendKnown: a.usedTokens !== null,
    reached: a.usedTokens !== null && a.usedTokens >= a.maxTotalTokens,
    running: a.status === 'active',
  } satisfies AutoContinueModel
}

/**
 * The pass to move to when the pass being watched hands over to the next one that Rook queued
 * itself. Only a reader who saw this pass running qualifies; a history link or a pass opened
 * already settled stays put, as does anything started by hand (no active auto-continue budget).
 */
export function nextPassToFollow(
  watched: boolean,
  review: Pick<Review, 'id' | 'phase' | 'autoContinue' | 'series'>,
): string | undefined {
  const next = review.series?.nextId
  if (
    !watched ||
    !next ||
    next === review.id ||
    isActive(review.phase) ||
    review.autoContinue?.status !== 'active'
  ) {
    return undefined
  }
  return next
}
