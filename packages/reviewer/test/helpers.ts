import type { ChatRequest, Json, Script, ScriptReply } from '../../../evals/scripted-provider'
import { textOf } from '../../../evals/scripted-provider'
import { isAssessment, statuses } from '../../../evals/assessment'

export { isAssessment, statuses } from '../../../evals/assessment'

export { makeRepo, bareClone, git } from '../../../evals/repo'
export { startScriptedProvider, textOf } from '../../../evals/scripted-provider'

type Call = { name: string; arguments: Record<string, Json> }

export interface Plan {
  /** Tool calls per investigation turn. */
  turns?: Array<Array<Call>>
  final?: Json
  /** Raw content returned for each final investigation attempt (overrides `final`). */
  rawFinals?: Array<string>
  verdict?: 'confirmed' | 'rejected' | ((req: ChatRequest) => 'confirmed' | 'rejected')
  verifierTurns?: Array<Array<Call>>
  /** Sent with each verdict as `replacement`, malformed values included. */
  replacement?: Json
  /** Sent with each verdict as `corrected`, malformed values included. */
  corrected?: Json
  usage?: null
}

const isVerifier = (req: ChatRequest) =>
  textOf(req.messages.find((m) => m.role === 'system') ?? { role: 'system' }).includes(
    'independent verifier',
  )

const assistantTurns = (req: ChatRequest) =>
  req.messages.filter((m) => m.role === 'assistant' && m.tool_calls).length

/** A script that plays fixed tool calls, then returns fixed structured answers. */
export const planned = (plan: Plan): Script => {
  let finals = 0
  return (req): ScriptReply => {
    const usage = plan.usage === null ? { usage: null } : {}
    if (isVerifier(req)) {
      const turn = assistantTurns(req)
      if (!req.response_format) {
        const calls = plan.verifierTurns?.[turn]
        return calls ? { toolCalls: calls, ...usage } : { content: 'checked', ...usage }
      }
      const v =
        typeof plan.verdict === 'function' ? plan.verdict(req) : (plan.verdict ?? 'confirmed')
      return {
        content: JSON.stringify({
          verdict: v,
          reason: `scripted ${v}`,
          evidence: [],
          ...(plan.replacement === undefined ? null : { replacement: plan.replacement }),
          ...(plan.corrected === undefined ? null : { corrected: plan.corrected }),
        }),
        ...usage,
      }
    }
    if (!req.response_format) {
      const calls = plan.turns?.[assistantTurns(req)]
      return calls ? { toolCalls: calls, ...usage } : { content: 'done', ...usage }
    }
    if (plan.rawFinals) {
      return { content: plan.rawFinals[Math.min(finals++, plan.rawFinals.length - 1)], ...usage }
    }
    const final = plan.final ?? {
      summary: 'No issues.',
      notes: [],
      walkthrough: [],
      candidates: [],
    }
    if (
      isAssessment(req.response_format) &&
      typeof final === 'object' &&
      final &&
      !Array.isArray(final)
    ) {
      const prompt = req.messages
        .filter((m) => m.role === 'user')
        .map(textOf)
        .join('\n')
      const ids = [...prompt.matchAll(/^### File (\d+): /gm)].map(([, id]) => Number(id))
      return { content: JSON.stringify({ ...statuses(ids.length, ids), ...final }), ...usage }
    }
    return { content: JSON.stringify(final), ...usage }
  }
}

export const candidate = (over: Record<string, Json> = {}) => ({
  path: 'src/users.ts',
  line: 10,
  title: 'findUser can return null',
  severity: 'major',
  trigger: 'Unknown id.',
  consequence: 'TypeError in caller.',
  explanation: 'Caller dereferences the result.',
  evidence: ['src/users.ts:10 returns null', 'src/greeting.ts:4 dereferences'],
  suggestion: null,
  ...over,
})

/** Whether a structured request asks for a per-entry assessment of numbered files. */
export const wantsAssessment = (req: ChatRequest) => isAssessment(req.response_format)

/** Numbered file entries in a conversation's first user message, as [id, path]. */
export const entriesOf = (req: ChatRequest): Array<[number, string]> => {
  const first = req.messages.find((m) => m.role === 'user')
  return first
    ? [...textOf(first).matchAll(/^### File (\d+): (?:\S+ -> )?(\S+) \(/gm)].map(
        ([, id, path]): [number, string] => [Number(id), path ?? ''],
      )
    : []
}

/** Tool rounds the model has run so far in this conversation. */
export const toolRounds = (req: ChatRequest) =>
  req.messages.filter((m) => m.role === 'assistant' && m.tool_calls?.length).length

/** Assessment fields for entries 1..total: `checked` entries are done, the rest still open. */
export const assessment = (total: number, checked: ReadonlyArray<number>) =>
  statuses(total, checked)
