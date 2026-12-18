// Offline regressions for how Rook proposes and verifies candidates: what the investigator is
// asked for, how much it may propose and verify, and what the verifier sees.
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatRequest } from '../../../evals/scripted-provider'
import { runEffect, verifyClaims } from '../src/index'
import { candidate, makeRepo, planned, startScriptedProvider, textOf } from './helpers'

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
const USERS_HEAD = `export interface User { name: string }
const users = new Map<string, User>()
export function findUser(id: string): User | null {
  const user = users.get(id)
  if (!user) {
    return null
  }
  return user
}
`
const GREETING = `import { findUser } from './users'
export function greet(id: string) {
  const user = findUser(id)
  return 'Hello ' + user.name
}
`

const fixture = (head = USERS_HEAD) =>
  makeRepo({
    base: { 'src/users.ts': USERS_BASE, 'src/greeting.ts': GREETING },
    changes: [{ 'src/users.ts': head }],
  })

const isVerifier = (req: ChatRequest) =>
  textOf(req.messages[0] ?? { role: 'system' }).includes('independent verifier')

describe('verifier oracle entry point', () => {
  it('sends each claim to a fresh verifier conversation and returns its verdict', async () => {
    const requests: Array<ChatRequest> = []
    const script = planned({
      verdict: (req) =>
        req.messages.map(textOf).join('\n').includes('second claim') ? 'rejected' : 'confirmed',
    })
    const provider = await startScriptedProvider((req) => {
      requests.push(req)
      return script(req)
    })
    const repo = fixture()
    cleanup.push(() => provider.close(), repo.cleanup)
    const verdicts = await runEffect(
      verifyClaims(
        {
          cwd: repo.dir,
          base: 'main',
          head: 'feature',
          model: { baseUrl: provider.baseUrl, model: 'scripted' },
        },
        [
          candidate({ line: 6, evidence: ['src/users.ts:6 returns null'] }),
          candidate({ line: 6, title: 'second claim', evidence: ['src/users.ts:3-6 changed'] }),
        ],
        { maxTokens: 50_000, maxRequests: 6, maxToolCalls: 6, wallSeconds: 60, maxTurns: 2 },
      ),
    )
    expect(verdicts.map((v) => v.verdict)).toEqual(['confirmed', 'rejected'])
    expect(requests.every(isVerifier)).toBe(true)
    // Each claim starts its own conversation: no request carries both claims.
    for (const req of requests) {
      const text = req.messages.map(textOf).join('\n')
      expect(text.includes('second claim') && text.includes('findUser can return null')).toBe(false)
    }
  })
})
