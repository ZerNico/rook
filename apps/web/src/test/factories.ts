import type { Activity, Phase, Review } from '@rook/core'

let seq = 0

export function activity(
  partial: Partial<Activity> & Pick<Activity, 'phase' | 'message'>,
): Activity {
  seq += 1
  return { id: seq, at: new Date(Date.UTC(2026, 11, 13, 10, 0, seq)).toISOString(), ...partial }
}

export function resetFactories() {
  seq = 0
}

export function makeReview(overrides: Partial<Review> = {}): Review {
  return {
    id: 'r1',
    repo: 'acme/widgets',
    pr: {
      number: 12,
      title: 'Add widget cache',
      author: 'octo',
      draft: false,
      base: 'main',
      head: 'feat/cache',
      headSha: 'abcdef1234567890',
      baseSha: '1234567890abcdef',
      fork: false,
      url: 'https://github.com/acme/widgets/pull/12',
    },
    phase: 'queued',
    createdAt: '2026-12-13T10:00:00.000Z',
    updatedAt: '2026-12-13T10:00:00.000Z',
    preview: true,
    model: 'test-model',
    activity: [],
    ...overrides,
  }
}

/** Build activity at explicit second offsets from 10:00:00Z. */
export function at(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 13, 10, 0, seconds)).toISOString()
}

export function act(
  id: number,
  seconds: number,
  phase: Phase,
  message: string,
  extra: Partial<Activity> = {},
): Activity {
  return { id, at: at(seconds), phase, message, ...extra }
}
