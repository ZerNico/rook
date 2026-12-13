import { definePair } from '../pair'

const base = `import { readFileSync } from 'node:fs'

export interface Settings {
  theme: 'light' | 'dark'
  pageSize: number
}

const defaults: Settings = { theme: 'light', pageSize: 25 }

export function loadSettings(path: string): Settings {
  try {
    return { ...defaults, ...JSON.parse(readFileSync(path, 'utf8')) }
  } catch {
    return defaults
  }
}
`

const changed = `import { readFile } from 'node:fs/promises'

export interface Settings {
  theme: 'light' | 'dark'
  pageSize: number
}

const defaults: Settings = { theme: 'light', pageSize: 25 }

export async function loadSettings(path: string): Promise<Settings> {
  try {
    return { ...defaults, ...JSON.parse(await readFile(path, 'utf8')) }
  } catch {
    return defaults
  }
}
`

const startup = `import { loadSettings } from './settings/store'

export async function boot(path: string) {
  const settings = await loadSettings(path)
  console.log(\`starting with page size \${settings.pageSize}\`)
}
`

export const pair = definePair({
  id: 'async-settings',
  bugClass: 'sync-to-async',
  title: 'Read settings without blocking the event loop',
  shared: { 'src/settings/store.ts': base, 'src/startup.ts': startup },
  change: { 'src/settings/store.ts': changed },
  anchor: { path: 'src/settings/store.ts', includes: 'export async function loadSettings' },
  regression: {
    'src/settings/render.ts': `import { loadSettings } from './store'

export function renderHeader(configPath: string): string {
  const settings = loadSettings(configPath)
  return \`<header class="\${settings.theme}">\`
}
`,
  },
  clean: {
    'src/settings/render.ts': `import { loadSettings } from './store'

export async function renderHeader(configPath: string): Promise<string> {
  const settings = await loadSettings(configPath)
  return \`<header class="\${settings.theme}">\`
}
`,
  },
})
