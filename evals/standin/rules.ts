// Every rule the stand-in knows. Add a detector file and list it here to teach it a bug class.
import { asyncConversion } from './detectors/async-conversion'
import { droppedDefault } from './detectors/dropped-default'
import { inPlaceMutation } from './detectors/in-place-mutation'
import { narrowedKey } from './detectors/narrowed-key'
import { newThrow } from './detectors/new-throw'
import { nullReturn } from './detectors/null-return'
import { parallelOrder } from './detectors/parallel-order'
import { removedGuard } from './detectors/removed-guard'
import { removedProperty } from './detectors/removed-property'
import { retryWrapper } from './detectors/retry-wrapper'
import { unsanitizedSink } from './detectors/unsanitized-sink'
import type { Rule } from './detector'

export const allRules: Array<Rule> = [
  nullReturn,
  asyncConversion,
  newThrow,
  removedProperty,
  removedGuard,
  unsanitizedSink,
  inPlaceMutation,
  droppedDefault,
  retryWrapper,
  parallelOrder,
  narrowedKey,
]
