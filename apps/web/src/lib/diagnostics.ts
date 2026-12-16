import { formatCount, plural } from './format'

/**
 * Display model for the optional per-stage usage a run reports. Historical results have none, so
 * a missing or malformed value yields nothing at all instead of invented zeros. Unknown token
 * counts stay unknown.
 */
const STAGES = ['investigation', 'synthesis', 'verification'] as const
type Stage = (typeof STAGES)[number]

const STAGE_LABEL: Record<Stage, string> = {
  investigation: 'Investigation',
  synthesis: 'Cross-file check',
  verification: 'Verification',
}

// Plain-language reasons. Anything not listed (a newer server) falls back to a generic sentence.
const STOP_REASON: Record<string, string> = {
  requests: 'too few requests remained for the next step',
  tokens: 'the next step exceeded the available token budget',
  tools: 'the tool call limit was reached',
  time: 'the time limit was reached',
  turns: 'the limit on model turns was reached',
  output: 'the model reply was cut off at its length limit',
  context: 'the material did not fit in the model context window',
  verifications: 'the limit on verification checks was reached',
  coverage: 'some planned files could not be covered',
  provider: 'the endpoint returned an error',
  'invalid-output': 'the model returned output Rook could not use',
  'needs-context': 'some files still needed more context, so they do not count as reviewed',
  'budget-reserve': 'Rook stopped early to keep budget for the remaining stages',
  rounds: 'the planned tool rounds were used up',
  'no-progress': 'the last tool round found no new code to read',
  'context-unavailable': 'the code an entry needs could not be read',
}
const UNKNOWN_REASON = 'a limit this version does not describe was reached'

export interface DiagnosticsStage {
  key: Stage
  label: string
  /** Request and tool counts as a sentence fragment, e.g. "3 requests · 5 tool calls". */
  activity: string
  /** "12,400 in / unknown out"; unreported counts read as unknown. */
  tokens: string
  /** Why this stage stopped, when it did. */
  stops: Array<string>
}

export interface DiagnosticsModel {
  stages: Array<DiagnosticsStage>
  /** One sentence per distinct stage and reason, in the order reported. */
  stops: Array<string>
  /** True when any stage reported stopping early. */
  stopped: boolean
}

const count = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const tokenCount = (v: unknown): v is number | null => v === null || count(v)
const isStage = (v: unknown): v is Stage => STAGES.some((s) => s === v)

/**
 * What a stored result may hold. Results are parsed JSON of unknown age, so every field is
 * optional and every value is checked before it is shown.
 */
interface StoredStage {
  requests?: unknown
  toolCalls?: unknown
  reported?: { inputTokens?: unknown; outputTokens?: unknown; missingRequests?: unknown }
  inputTokens?: unknown
  outputTokens?: unknown
}
interface StoredDiagnostics {
  stages?: Partial<Record<Stage, StoredStage | null>> | null
  stops?: Array<{ stage?: unknown; code?: unknown } | null> | null
}

export function stopSentence(stage: Stage, code: string): string {
  return `${STAGE_LABEL[stage]}: ${STOP_REASON[code] ?? UNKNOWN_REASON}.`
}

export function diagnosticsModel(
  result: { diagnostics?: StoredDiagnostics | null } | undefined,
): DiagnosticsModel | undefined {
  const raw = result?.diagnostics
  if (!raw?.stages) {
    return undefined
  }
  const seen = new Set<string>()
  const stops: Array<{ stage: Stage; sentence: string }> = []
  for (const s of Array.isArray(raw.stops) ? raw.stops : []) {
    if (!isStage(s?.stage) || typeof s.code !== 'string') {
      continue
    }
    const sentence = stopSentence(s.stage, s.code)
    if (!seen.has(sentence)) {
      seen.add(sentence)
      stops.push({ stage: s.stage, sentence })
    }
  }
  const stages: Array<DiagnosticsStage> = []
  for (const key of STAGES) {
    const u = raw.stages[key]
    const requests = u?.requests
    const toolCalls = u?.toolCalls
    const inputTokens = u?.inputTokens
    const outputTokens = u?.outputTokens
    if (
      !count(requests) ||
      !count(toolCalls) ||
      !tokenCount(inputTokens) ||
      !tokenCount(outputTokens)
    ) {
      continue
    }
    const partial = u?.reported
    const lowerBound =
      partial &&
      count(partial.inputTokens) &&
      count(partial.outputTokens) &&
      count(partial.missingRequests) &&
      partial.missingRequests > 0 &&
      (partial.inputTokens > 0 || partial.outputTokens > 0)
        ? `at least ${formatCount(partial.inputTokens)} in / ${formatCount(partial.outputTokens)} out · ${plural(partial.missingRequests, 'request')} missing usage`
        : undefined
    const why: Array<string> = []
    for (const s of stops) {
      if (s.stage === key) {
        why.push(s.sentence)
      }
    }
    stages.push({
      key,
      label: STAGE_LABEL[key],
      activity: `${plural(requests, 'request')} · ${plural(toolCalls, 'tool call')}`,
      tokens: lowerBound ?? `${formatCount(inputTokens)} in / ${formatCount(outputTokens)} out`,
      stops: why,
    })
  }
  if (!stages.length && !stops.length) {
    return undefined
  }
  return { stages, stops: stops.map((s) => s.sentence), stopped: stops.length > 0 }
}

/** Short clause for the headline of an incomplete run; the full list lives under the details. */
export function stopHeadline(model: DiagnosticsModel | undefined): string | undefined {
  if (!model?.stopped) {
    return undefined
  }
  const shown = model.stops.slice(0, 2).join(' ')
  const more = model.stops.length - 2
  return more > 0 ? `${shown} ${plural(more, 'more reason')} below.` : shown
}
