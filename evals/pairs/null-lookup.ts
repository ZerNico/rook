import { definePair } from '../pair'

const base = `export interface User {
  id: string
  name: string
}

const users = new Map<string, User>([['1', { id: '1', name: 'Ada' }]])

export function findUser(id: string): User {
  const user = users.get(id)
  if (!user) throw new Error(\`unknown user \${id}\`)
  return user
}
`

const changed = `export interface User {
  id: string
  name: string
}

const users = new Map<string, User>([['1', { id: '1', name: 'Ada' }]])

export function findUser(id: string): User | null {
  const user = users.get(id)
  if (!user) return null
  return user
}
`

export const pair = definePair({
  id: 'null-lookup',
  bugClass: 'null-return',
  title: 'Return null for unknown users',
  shared: { 'src/users.ts': base },
  change: { 'src/users.ts': changed },
  anchor: { path: 'src/users.ts', includes: 'return null' },
  regression: {
    'src/greeting.ts': `import { findUser } from './users'

export function greet(id: string): string {
  const user = findUser(id)
  return \`Hello, \${user.name}!\`
}
`,
  },
  clean: {
    'src/greeting.ts': `import { findUser } from './users'

export function greet(id: string): string {
  const user = findUser(id)
  if (!user) return 'Hello, guest!'
  return \`Hello, \${user.name}!\`
}
`,
  },
})
