import { Schema } from 'effect'

// Several Chat Completions gateways reject minimum/maximum in structured output.
// Keep Effect's safe-integer check locally, but send only the portable JSON type.
export const WireInt = Schema.Number.check(
  Schema.isInt({ toJsonSchema: () => ({ type: 'integer' }) }),
)
