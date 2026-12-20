// Offline regressions for a verifier that confirms a claim on another trigger than the one the
// claim states: Rook publishes what the verifier confirmed, never the trigger it found wrong.
import { afterEach, describe, expect, it } from 'vitest'
import { Schema } from 'effect'
import type { Json } from '../../../evals/scripted-provider'
import { reviewWith, runEffect, verifyClaims } from '../src/index'
import { correctedOf } from '../src/candidates'
import { PlainVerdict, VERIFIER_SYSTEM, Verdict } from '../src/prompts'
import { candidate, makeRepo, planned, startScriptedProvider } from './helpers'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn()
  }
})

const USERS_BASE = `export interface User { name: string }
const users = new Map<string, User>()
export function findUser(id: string): User {
  const user = users.get(id)
  if (!user) {
    return { name: 'guest' }
  }
  return user
}
`
const USERS_HEAD = USERS_BASE.replace('): User {', '): User | null {').replace(
  "return { name: 'guest' }",
  'return null',
)
const GREETING = `import { findUser } from './users'
export function greet(id: string) {
  const user = findUser(id)
  return 'Hello ' + user.name
}
`

const claim = candidate({
  line: 6,
  trigger: 'An empty id is passed.',
  consequence: 'The server stops.',
  explanation: 'The claim explains the stated trigger.',
  evidence: ['src/users.ts:6 returns null'],
  suggestion: 'Reject empty ids before the lookup.',
})

const CONFIRMED = {
  trigger: 'An id that is not in the map reaches greet, which reads name of null and throws.',
  explanation: 'findUser now returns null for an unknown id and greet does not check for it.',
}

const review = async (verdict: { corrected?: Json; replacement?: Json }) => {
  const provider = await startScriptedProvider(
    planned({
      final: { summary: 'Users.', walkthrough: [], candidates: [claim] },
      verdict: 'confirmed',
      ...verdict,
    }),
  )
  const repo = makeRepo({
    base: { 'src/users.ts': USERS_BASE, 'src/greeting.ts': GREETING },
    changes: [{ 'src/users.ts': USERS_HEAD }],
  })
  cleanup.push(() => provider.close(), repo.cleanup)
  return runEffect(
    reviewWith({
      cwd: repo.dir,
      base: 'main',
      head: 'feature',
      model: { baseUrl: provider.baseUrl, model: 'scripted' },
    }),
  )
}

describe('a verdict that confirms another trigger than the claim states', () => {
  it('publishes the trigger and explanation the verifier confirmed and drops the suggestion', async () => {
    const result = await review({ corrected: { ...CONFIRMED, suggestionFits: false } })
    expect(result.findings).toHaveLength(1)
    const [finding] = result.findings
    expect(finding?.failureScenario).toBe(CONFIRMED.trigger)
    expect(finding?.explanation).toBe(CONFIRMED.explanation)
    // Nothing of the trigger the verifier found wrong is published.
    expect(JSON.stringify(finding)).not.toContain('An empty id is passed.')
    expect(JSON.stringify(finding)).not.toContain('The server stops.')
    expect(JSON.stringify(finding)).not.toContain('The claim explains the stated trigger.')
    // The suggestion was written for the other trigger.
    expect(finding?.suggestion).toBeUndefined()
    // The finding keeps its place and name, so later passes still recognise it.
    expect(finding).toMatchObject({ path: 'src/users.ts', line: 6, title: claim.title })
    expect(finding?.evidence.at(-1)).toBe('Verification: scripted confirmed')
    // The result says that these are the verifier's words, so reports can tell the two apart.
    expect(finding?.triggerCorrected).toBe(true)
    expect(result.complete).toBe(true)
  })

  it('does not repeat a corrected explanation as a verification note', async () => {
    const result = await review({
      corrected: { ...CONFIRMED, explanation: 'scripted confirmed', suggestionFits: false },
    })
    expect(result.findings[0]).toMatchObject({
      triggerCorrected: true,
      explanation: 'scripted confirmed',
      evidence: claim.evidence,
    })
  })

  it('keeps the suggestion only when the verifier says it fixes the confirmed case', async () => {
    const result = await review({ corrected: { ...CONFIRMED, suggestionFits: true } })
    expect(result.findings[0]?.failureScenario).toBe(CONFIRMED.trigger)
    expect(result.findings[0]?.suggestion).toBe('Reject empty ids before the lookup.')
  })

  it("keeps the verifier's own edit, which it wrote for the case it confirmed", async () => {
    const result = await review({
      corrected: { ...CONFIRMED, suggestionFits: false },
      replacement: { before: ['    return null'], after: ["    return { name: 'guest' }"] },
    })
    expect(result.findings[0]?.suggestion).toBeUndefined()
    expect(result.findings[0]?.replacement).toEqual({
      before: ['    return null'],
      after: ["    return { name: 'guest' }"],
    })
  })

  it('bounds the published text', async () => {
    const long = 'A sentence about the failure. '.repeat(200)
    const result = await review({
      corrected: { trigger: long, explanation: long, suggestionFits: false },
    })
    expect(result.findings[0]?.failureScenario.length).toBeLessThanOrEqual(1200)
    expect(result.findings[0]?.explanation.length).toBeLessThanOrEqual(1200)
  })
})

describe('a verdict without a usable corrected trigger', () => {
  it.each([
    ['no corrected field, as older verifiers answered', {}],
    ['a null corrected field', { corrected: null }],
  ])('reads %s as the stated trigger confirmed', async (_, verdict) => {
    const result = await review(verdict)
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0]?.failureScenario).toBe('An empty id is passed. The server stops.')
    expect(result.findings[0]?.explanation).toBe('scripted confirmed')
    expect(result.findings[0]?.suggestion).toBe('Reject empty ids before the lookup.')
    expect(result.findings[0]).not.toHaveProperty('triggerCorrected')
    expect(result.complete).toBe(true)
  })

  it.each([
    [
      'an empty trigger',
      { trigger: '   ', explanation: CONFIRMED.explanation, suggestionFits: false },
    ],
    ['an empty explanation', { trigger: CONFIRMED.trigger, explanation: '', suggestionFits: true }],
    ['a trigger that names nothing', { trigger: 'n/a', explanation: 'x', suggestionFits: false }],
    ['a missing explanation', { trigger: CONFIRMED.trigger, suggestionFits: false }],
    ['a value that is not an object', 'the other trigger'],
  ] satisfies Array<[string, Json]>)(
    'does not confirm with %s: neither trigger may be published',
    async (_, corrected) => {
      const result = await review({ corrected })
      expect(result.findings).toEqual([])
      expect(result.rejected).toHaveLength(1)
      expect(result.rejected[0]?.reason).toMatch(/^Not verified because /)
      expect(result.complete).toBe(false)
    },
  )
})

describe('verdict format', () => {
  const decode = Schema.decodeUnknownOption(Verdict)
  const decodePlain = Schema.decodeUnknownOption(PlainVerdict)

  it('still reads verdicts written before the corrected field existed', () => {
    const older = { verdict: 'confirmed', reason: 'It fails.', evidence: ['src/users.ts:6 x'] }
    for (const value of [older, { ...older, replacement: null }]) {
      const verdict = decode(value)
      expect(verdict._tag).toBe('Some')
      expect(verdict._tag === 'Some' ? correctedOf(verdict.value) : 'unreadable').toBe('stated')
    }
    expect(decodePlain(older)._tag).toBe('Some')
  })

  it('tells a corrected trigger from a stated one and from an unusable one', () => {
    const base: typeof PlainVerdict.Type = { verdict: 'confirmed', reason: 'r', evidence: [] }
    expect(correctedOf(base)).toBe('stated')
    expect(correctedOf({ ...base, corrected: null })).toBe('stated')
    expect(correctedOf({ ...base, corrected: { ...CONFIRMED, suggestionFits: true } })).toEqual({
      ...CONFIRMED,
      suggestionFits: true,
    })
    expect(
      correctedOf({ ...base, corrected: { trigger: ' ', explanation: 'e', suggestionFits: true } }),
    ).toBe('unusable')
    // The plain verdict, used when the optional edit is malformed, keeps the correction.
    const plain = decodePlain({ ...base, corrected: { ...CONFIRMED, suggestionFits: false } })
    expect(plain._tag === 'Some' ? correctedOf(plain.value) : 'unreadable').toMatchObject(CONFIRMED)
  })

  it('asks the verifier for the trigger it confirmed', () => {
    expect(VERIFIER_SYSTEM).toContain(
      '"corrected": {"trigger": string, "explanation": string, "suggestionFits": boolean} | null',
    )
    expect(VERIFIER_SYSTEM).toContain('Rook publishes your trigger and explanation in place of')
    expect(VERIFIER_SYSTEM).toContain(
      'Use null for "corrected" when the trigger the claim states holds.',
    )
    expect(VERIFIER_SYSTEM).not.toMatch(/[;–—]/)
  })
})

describe('verifier oracle with a corrected trigger', () => {
  it('counts the claim as confirmed and says that the trigger was corrected', async () => {
    const provider = await startScriptedProvider(
      planned({ verdict: 'confirmed', corrected: { ...CONFIRMED, suggestionFits: false } }),
    )
    const repo = makeRepo({
      base: { 'src/users.ts': USERS_BASE, 'src/greeting.ts': GREETING },
      changes: [{ 'src/users.ts': USERS_HEAD }],
    })
    cleanup.push(() => provider.close(), repo.cleanup)
    const [verdict] = await runEffect(
      verifyClaims(
        {
          cwd: repo.dir,
          base: 'main',
          head: 'feature',
          model: { baseUrl: provider.baseUrl, model: 'scripted' },
        },
        [{ ...claim, severity: 'major' }],
        { maxTokens: 50_000, maxRequests: 6, maxToolCalls: 6, wallSeconds: 60, maxTurns: 2 },
      ),
    )
    expect(verdict).toMatchObject({ verdict: 'confirmed', corrected: true })
  })
})
