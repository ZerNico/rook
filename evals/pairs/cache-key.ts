import { definePair } from '../pair'

const store = `const entries = new Map<string, unknown>()

export function getCached(key: string): unknown {
  return entries.get(key)
}

export function setCached(key: string, value: unknown): void {
  entries.set(key, value)
}
`

const base = `export function cacheKey(scope: string, id: string): string {
  return \`\${scope}:\${id}\`
}
`

const changed = `export function cacheKey(scope: string, id: string): string {
  return id
}
`

const users = `import { cacheKey } from '../cache/key'
import { getCached, setCached } from '../cache/store'

export async function loadUser(id: string, fetchUser: (id: string) => Promise<object>) {
  const key = cacheKey('user', id)
  const hit = getCached(key)
  if (hit) return hit
  const user = await fetchUser(id)
  setCached(key, user)
  return user
}
`

export const pair = definePair({
  id: 'cache-key',
  bugClass: 'narrowed-key',
  title: 'Key cached entries by id',
  heldOut: true,
  shared: {
    'src/cache/store.ts': store,
    'src/cache/key.ts': base,
    'src/accounts/user.ts': users,
  },
  change: { 'src/cache/key.ts': changed },
  anchor: { path: 'src/cache/key.ts', includes: 'return id' },
  regression: {
    'src/accounts/team.ts': `import { cacheKey } from '../cache/key'
import { getCached, setCached } from '../cache/store'

// Team ids and user ids come from separate sequences, so the id 7 exists in both tables.
export async function loadTeam(id: string, fetchTeam: (id: string) => Promise<object>) {
  const key = cacheKey('team', id)
  const hit = getCached(key)
  if (hit) return hit
  const team = await fetchTeam(id)
  setCached(key, team)
  return team
}
`,
  },
  clean: {
    'src/accounts/refresh.ts': `import { cacheKey } from '../cache/key'
import { setCached } from '../cache/store'

export async function refreshUser(id: string, fetchUser: (id: string) => Promise<object>) {
  const user = await fetchUser(id)
  setCached(cacheKey('user', id), user)
  return user
}
`,
  },
})
