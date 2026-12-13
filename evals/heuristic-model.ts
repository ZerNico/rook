// The default deterministic stand-in model, kept at its original path for the CLI and server tests.
// It is a tool-using multi-rule model: see standin/model.ts for how it works and what it cannot show.
import { makeStandin } from './standin/model'

export { nullReturns, unguarded } from './standin/detectors/null-return'
export { makeStandin } from './standin/model'
export type { StandinOptions } from './standin/model'

/** Script entry point: dispatches on the system prompt, like a real model would on its role. */
export const heuristicModel = makeStandin()
