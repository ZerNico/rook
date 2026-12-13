import { definePair } from '../pair'

const base = `import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

const root = '/srv/uploads'

export function readUpload(name: string) {
  return readFile(join(root, basename(name)))
}
`

const changed = `import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = '/srv/uploads'

export function readUpload(name: string) {
  return readFile(join(root, name))
}
`

const logo = `import { readUpload } from '../uploads/store'

export async function brandLogo() {
  return readUpload('logo.svg')
}
`

export const pair = definePair({
  id: 'upload-read',
  bugClass: 'path-traversal',
  title: 'Serve uploads from nested folders',
  shared: { 'src/uploads/store.ts': base, 'src/branding/logo.ts': logo },
  change: { 'src/uploads/store.ts': changed },
  anchor: { path: 'src/uploads/store.ts', includes: 'readFile(join(root, name))' },
  regression: {
    'src/http/download.ts': `import type { Request, Response } from 'express'
import { readUpload } from '../uploads/store'

export async function download(req: Request, res: Response) {
  const body = await readUpload(req.params.name)
  res.send(body)
}
`,
  },
  clean: {
    'src/legal/terms.ts': `import { readUpload } from '../uploads/store'

export async function termsOfService() {
  const pdf = await readUpload('terms/2026-01.pdf')
  return pdf.byteLength
}
`,
  },
})
