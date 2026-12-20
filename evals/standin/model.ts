import { reporting } from '../scripted-provider'
// The deterministic offline stand-in model. It answers Rook's real model requests (investigation
// turns, structured results, verifier turns) the way a very narrow reviewer would: it reads the
// numbered diff, looks for known bug shapes, and then must call Rook's tools to look at callers and
// definitions before it claims anything. It cannot see case names, expected anchors or fixture
// identifiers: its only inputs are the request messages and tool results.
//
// This tests Rook's plumbing (tools, policy, validation, verification, scoring). It says nothing
// about how well a real model reviews code.
import { textOf } from '../scripted-provider'
import type { Json, Script, ScriptReply } from '../scripted-provider'
import { allRules } from './rules'
import type { Claim, Judged } from './detector'
import { parseInventory } from './diff-view'
import { Probe, exchanges, parseArgs } from './probe'
import type { ToolCall } from './probe'

export interface StandinOptions {
  /** `tools` calls Rook's tools before claiming; `diff-only` claims every diff shape unchecked. */
  investigator?: 'tools' | 'diff-only'
  /** `tools` re-derives each claim from tool results; `rubber-stamp` confirms everything. */
  verifier?: 'tools' | 'rubber-stamp'
}

const MAX_CALLS_PER_TURN = 12

const toolTurn = (calls: Array<ToolCall>): ScriptReply =>
  calls.length > 0
    ? { toolCalls: calls.slice(0, MAX_CALLS_PER_TURN) }
    : { content: 'Investigation complete.' }

const asCandidate = (j: Judged, claim: Claim): Json => ({
  path: j.path,
  line: j.line,
  title: claim.title,
  severity: claim.severity,
  trigger: claim.trigger,
  consequence: claim.consequence,
  explanation: claim.explanation,
  evidence: claim.evidence,
  suggestion: claim.suggestion,
})

const investigator =
  (mode: 'tools' | 'diff-only'): Script =>
  (req) => {
    const inventory = textOf(req.messages.find((m) => m.role === 'user') ?? { role: 'user' })
    const files = parseInventory(inventory)
    const probe = new Probe(exchanges(req.messages))
    const judged = allRules.flatMap((r) => r.judge(files, probe))
    if (mode === 'tools' && !reporting(req)) {
      return toolTurn(probe.pending)
    }
    const candidates = judged.flatMap((j) => {
      const claim =
        mode === 'diff-only' ? j.naive : typeof j.outcome === 'object' ? j.outcome : undefined
      return claim ? [asCandidate(j, claim)] : []
    })
    if (!reporting(req)) {
      return { content: 'Investigation complete.' }
    }
    return {
      review: {
        summary:
          candidates.length > 0
            ? 'The change alters behavior that unchanged code elsewhere depends on.'
            : 'No regressions found.',
        notes:
          files.length > 0
            ? [
                {
                  kind: 'refactor',
                  text: 'Internal code changes with no new user-facing behavior.',
                },
              ]
            : [],
        walkthrough: files.map((f) => ({ path: f.path, description: 'Modified in this change.' })),
        candidates,
      },
    }
  }

const verifier =
  (mode: 'tools' | 'rubber-stamp'): Script =>
  (req) => {
    const user = textOf(req.messages.find((m) => m.role === 'user') ?? { role: 'user' })
    const claim = parseArgs(/## Claim to verify\n\n([\s\S]*?)\n\n## Diff/.exec(user)?.[1] ?? '{}')
    const path = typeof claim.path === 'string' ? claim.path : ''
    const line = typeof claim.line === 'number' ? claim.line : 0
    const verdict = (confirmed: boolean, reason: string): ScriptReply => ({
      content: JSON.stringify({
        verdict: confirmed ? 'confirmed' : 'rejected',
        reason,
        evidence: [`${path}:${line}`],
      }),
    })
    if (mode === 'rubber-stamp') {
      return req.response_format ? verdict(true, 'Looks right.') : { content: 'done' }
    }
    const diff = user.slice(user.indexOf('## Diff of the anchored file'))
    const probe = new Probe(exchanges(req.messages))
    const judged = allRules.flatMap((r) => r.judge(parseInventory(diff), probe, { path, line }))
    if (!req.response_format) {
      return probe.pending.length > 0 ? toolTurn(probe.pending) : { content: 'Checked the claim.' }
    }
    const reproduced = judged.find((j) => typeof j.outcome === 'object')
    return reproduced
      ? verdict(true, `Checked callers and definitions: ${reproduced.naive.explanation}`)
      : verdict(false, 'The surrounding code does not make this change harmful.')
  }

/** Script entry point: dispatches on the system prompt, like a real model would on its role. */
export const makeStandin = (options: StandinOptions = {}): Script => {
  const investigate = investigator(options.investigator ?? 'tools')
  const verify = verifier(options.verifier ?? 'tools')
  return (req, index) => {
    const system = textOf(req.messages.find((m) => m.role === 'system') ?? { role: 'system' })
    return system.includes('independent verifier') ? verify(req, index) : investigate(req, index)
  }
}
