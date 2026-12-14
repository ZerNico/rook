import { createGitHub } from '@rook/github'
import { githubHost } from './hosts'
import { reviewWith, testProvider } from '@rook/reviewer'
import type { Engines } from './ports'

/** Production wiring. Tests inject doubles that satisfy the same ports. */
export const engines: Engines = {
  reviewer: { review: (input, options) => reviewWith(input, options), testProvider },
  hosts: [githubHost(createGitHub())],
}
