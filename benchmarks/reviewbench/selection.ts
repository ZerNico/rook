// This module never opens golden findings. Only the two pinned input catalogs
// and the repository names already used for development determine the sample.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import old from '../coderabbit/cases.json' with { type: 'json' }
import frozen from './holdout.json' with { type: 'json' }

export const revision = '5aab619cf8521b648027c8741e4a907f2e3e5825'
const digest = (s: string) => createHash('sha256').update(s).digest('hex')

export interface Entry {
  nwo: string
  repo: string
  pr_number: number
  base: string
  head: string
  title: string
  body: string
  language: string
  files_changed: number
  lines_added: number
  lines_removed: number
  repo_size_kb: number
}

export function select(entries: ReadonlyArray<Entry>, excluded: ReadonlyArray<string>) {
  const used = new Set(excluded.map((s) => s.toLowerCase()))
  const picked: Array<{ id: string; entry: Entry }> = []
  const ranked = entries
    .map((entry) => ({ entry, key: digest(`review-v1:${entry.head}`) }))
    .sort((a, b) => a.key.localeCompare(b.key))
  for (const language of ['TypeScript', 'Python', 'Go', 'Rust']) {
    for (const size of ['small', 'medium']) {
      const match = ranked.find(({ entry: e }) => {
        const lines = e.lines_added + e.lines_removed
        return (
          e.language === language &&
          !used.has(e.nwo.toLowerCase()) &&
          e.lines_added > 0 &&
          lines >= 30 &&
          lines <= 800 &&
          lines < 180 === (size === 'small') &&
          e.files_changed <= 20 &&
          e.repo_size_kb <= 150_000
        )
      })
      if (!match) {
        throw new Error(`Missing ${language} ${size} case`)
      }
      used.add(match.entry.nwo.toLowerCase())
      picked.push({ id: `${language.toLowerCase()}-${size}`, entry: match.entry })
    }
  }
  return picked
}

const isEntry = (row: unknown): row is Entry => {
  if (typeof row !== 'object' || row === null) {
    return false
  }
  const data = new Map<string, unknown>(Object.entries(row))
  return (
    ['nwo', 'repo', 'base', 'head', 'title', 'body', 'language'].every(
      (k) => typeof data.get(k) === 'string',
    ) &&
    ['pr_number', 'files_changed', 'lines_added', 'lines_removed', 'repo_size_kb'].every((k) =>
      Number.isSafeInteger(data.get(k)),
    )
  )
}

// Validate the exact upstream bytes before interpreting untrusted metadata.
async function catalog(path: string, expected: string): Promise<Array<Entry>> {
  const text = await readFile(path, 'utf8')
  if (digest(text) !== expected) {
    throw new Error('ReviewBench input does not match the pinned revision')
  }
  const rows: unknown = JSON.parse(text)
  if (!Array.isArray(rows) || !rows.every(isEntry)) {
    throw new Error('Invalid ReviewBench catalog')
  }
  return rows
}

export async function holdout(manifest: string, test: string) {
  const entries = await catalog(
    manifest,
    'b11a9d68b16faf6681050f506ebf5629bacae5a53b66da49ec401ba90d12fd4c',
  )
  const smoke = await catalog(
    test,
    '0f277447878a0b02f587c0b40a76a74985d9d1db3cb212d9dfbc97b1d1270f60',
  )
  const picked = select(entries, [...smoke.map((c) => c.nwo), ...old.cases.map((c) => c.repo)])
  if (
    picked.length !== frozen.length ||
    picked.some(
      ({ id, entry }, i) =>
        id !== frozen[i].id || entry.head !== frozen[i].head || entry.base !== frozen[i].base,
    )
  ) {
    throw new Error('ReviewBench selection differs from the frozen holdout')
  }
  return picked
}
