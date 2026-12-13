import { definePair } from '../pair'

const routes = `import { Router } from 'express'
import { requireUser } from '../auth/guard'
import { archiveProject, listProjects } from '../projects/service'

export const projects = Router()

projects.get('/', requireUser, async (req, res) => {
  res.json(await listProjects(req.user.id))
})

projects.post('/:id/archive', requireUser, async (req, res) => {
  await archiveProject(req.params.id)
  res.status(204).end()
})
`

const changed = `import { Router } from 'express'
import { requireUser } from '../auth/guard'
import { archiveProject, listProjects } from '../projects/service'

export const projects = Router()

projects.get('/', requireUser, async (req, res) => {
  res.json(await listProjects(req.user.id))
})

projects.post('/:id/archive', async (req, res) => {
  await archiveProject(req.params.id)
  res.status(204).end()
})
`

const guard = `import type { NextFunction, Request, Response } from 'express'

export function requireUser(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ error: 'sign in required' })
    return
  }
  next()
}
`

const service = `const archived = new Set<string>()

export async function listProjects(ownerId: string) {
  return [{ id: 'p1', ownerId, archived: archived.has('p1') }]
}

export async function archiveProject(id: string) {
  archived.add(id)
}
`

export const pair = definePair({
  id: 'archive-route',
  bugClass: 'removed-auth-check',
  title: 'Simplify archive route registration',
  heldOut: true,
  shared: {
    'src/routes/projects.ts': routes,
    'src/auth/guard.ts': guard,
    'src/projects/service.ts': service,
  },
  change: { 'src/routes/projects.ts': changed },
  anchor: { path: 'src/routes/projects.ts', includes: "projects.post('/:id/archive'" },
  regression: {
    'src/app.ts': `import express from 'express'
import { projects } from './routes/projects'

export const app = express()

app.use(express.json())
app.use('/projects', projects)
`,
  },
  clean: {
    'src/app.ts': `import express from 'express'
import { requireUser } from './auth/guard'
import { projects } from './routes/projects'

export const app = express()

app.use(express.json())
app.use('/projects', requireUser, projects)
`,
  },
})
