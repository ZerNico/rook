import { definePair } from '../pair'

const base = `import { createWorkspace, seedDefaults } from './store'

export async function provision(id: string) {
  await createWorkspace(id)
  await seedDefaults(id)
}
`

const changed = `import { createWorkspace, seedDefaults } from './store'

export async function provision(id: string) {
  await Promise.all([createWorkspace(id), seedDefaults(id)])
}
`

// Creation can reject (an over-long id). Default records are internal: they are only ever read
// through a workspace that exists, so a record left behind for an id that was never created is
// never visible and is replaced the next time that id is provisioned.
const header = `export interface Workspace {
  id: string
  createdAt: number
}

const workspaces = new Map<string, Workspace>()
const defaults = new Map<string, string[]>()

async function ensureQuota(id: string) {
  if (id.length > 64) throw new Error('workspace id too long')
}

export async function createWorkspace(id: string) {
  await ensureQuota(id)
  workspaces.set(id, { id, createdAt: Date.now() })
}

export function readWorkspace(id: string) {
  const workspace = workspaces.get(id)
  return workspace ? { ...workspace, defaults: defaults.get(id) ?? [] } : undefined
}
`

export const pair = definePair({
  id: 'workspace-provision',
  bugClass: 'ordering-dependency',
  title: 'Provision workspaces in parallel',
  shared: { 'src/workspaces/provision.ts': base },
  change: { 'src/workspaces/provision.ts': changed },
  anchor: { path: 'src/workspaces/provision.ts', includes: 'await Promise.all' },
  regression: {
    'src/workspaces/store.ts': `${header}
export async function seedDefaults(id: string) {
  if (!workspaces.has(id)) throw new Error(\`unknown workspace \${id}\`)
  defaults.set(id, ['welcome'])
}
`,
  },
  clean: {
    'src/workspaces/store.ts': `${header}
export async function seedDefaults(id: string) {
  defaults.set(id, ['welcome'])
}
`,
  },
})
