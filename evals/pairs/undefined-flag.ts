import { definePair } from '../pair'

const base = `export interface Flag {
  key: string
  enabled: boolean
}

const flags: Flag[] = [{ key: 'beta', enabled: true }]

export function getFlag(key: string): Flag {
  const flag = flags.find((f) => f.key === key)
  return flag ?? { key, enabled: false }
}
`

const changed = `export interface Flag {
  key: string
  enabled: boolean
}

const flags: Flag[] = [{ key: 'beta', enabled: true }]

export function getFlag(key: string): Flag | undefined {
  const flag = flags.find((f) => f.key === key)
  if (!flag) return undefined
  return flag
}
`

export const pair = definePair({
  id: 'undefined-flag',
  bugClass: 'null-return',
  title: 'Missing flags are undefined',
  heldOut: true,
  shared: { 'src/config/flags.ts': base },
  change: { 'src/config/flags.ts': changed },
  anchor: { path: 'src/config/flags.ts', includes: 'return undefined' },
  regression: {
    'src/features/enabled.ts': `import { getFlag } from '../config/flags'

export const isEnabled = (key: string) => getFlag(key).enabled
`,
  },
  clean: {
    'src/features/enabled.ts': `import { getFlag } from '../config/flags'

export const isEnabled = (key: string) => getFlag(key)?.enabled ?? false
`,
  },
})
