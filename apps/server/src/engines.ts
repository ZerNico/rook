import {
  commands,
  connect,
  publication,
  publish,
  publishOnce,
  pulls,
  pullStatus,
  repositories,
  withSnapshot,
} from '@rook/github'
import { reviewWith, testProvider } from '@rook/reviewer'
import type { Engines } from './ports'

/** Production wiring. Tests inject doubles that satisfy the same ports. */
export const engines: Engines = {
  reviewer: { review: (input, options) => reviewWith(input, options), testProvider },
  github: {
    connect,
    repositories,
    pulls,
    pullStatus,
    withSnapshot,
    publication,
    publish,
    publishOnce,
    commands,
  },
}
