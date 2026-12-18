import { createGitHub } from '@rook/github'
import { githubHost } from './hosts'
import { answerFinding, reviewWith, testProvider } from '@rook/reviewer'
import type { Engines } from './ports'

/** Production wiring. Tests inject doubles that satisfy the same ports. */
export const engines: Engines = {
  reviewer: {
    review: (input, options) => reviewWith(input, options),
    answer: (input) => answerFinding(input),
    testProvider,
  },
  hosts: [githubHost(createGitHub())],
}
