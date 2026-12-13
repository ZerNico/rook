import { definePair } from '../pair'

const base = `export interface Entry {
  name: string
  score: number
}

export function rankEntries(entries: Entry[]): Entry[] {
  return [...entries].sort((a, b) => b.score - a.score)
}
`

const changed = `export interface Entry {
  name: string
  score: number
}

export function rankEntries(entries: Entry[]): Entry[] {
  return entries.sort((a, b) => b.score - a.score)
}
`

const archive = `import { rankEntries } from './sort'
import type { Entry } from './sort'

declare function loadEntries(): Promise<Entry[]>

export async function archiveTop(): Promise<Entry[]> {
  return rankEntries(await loadEntries()).slice(0, 10)
}
`

export const pair = definePair({
  id: 'leaderboard',
  bugClass: 'shared-mutation',
  title: 'Sort entries without copying them first',
  shared: { 'src/ranking/sort.ts': base, 'src/ranking/archive.ts': archive },
  change: { 'src/ranking/sort.ts': changed },
  anchor: { path: 'src/ranking/sort.ts', includes: 'return entries.sort' },
  regression: {
    'src/ranking/board.ts': `import { rankEntries } from './sort'
import type { Entry } from './sort'

const entries: Entry[] = []

export function submit(name: string, score: number) {
  entries.push({ name, score })
}

export function latest(): Entry | undefined {
  return entries.at(-1)
}

export function topThree(): Entry[] {
  return rankEntries(entries).slice(0, 3)
}
`,
  },
  clean: {
    'src/ranking/board.ts': `import { rankEntries } from './sort'
import type { Entry } from './sort'

const entries: Entry[] = []

export function submit(name: string, score: number) {
  entries.push({ name, score })
}

export function latest(): Entry | undefined {
  return entries.at(-1)
}

export function topThree(): Entry[] {
  return rankEntries(entries.filter((e) => e.score > 0)).slice(0, 3)
}
`,
  },
})
