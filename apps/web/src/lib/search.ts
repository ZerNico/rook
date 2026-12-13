import type { WorkspaceTab } from '../components/review-workspace'
import type { ShellFilter } from '../components/review-list'

export interface InboxSearch {
  q?: string
  f?: ShellFilter
}
export interface ReviewSearch extends InboxSearch {
  tab?: WorkspaceTab
  file?: string
  line?: number
  finding?: string
  issue?: number
  scope?: 'pass'
  archive?: string
  term?: string
  focus?: number
}

/**
 * Route search params arrive as untyped URL data. These helpers read one field and hand back a
 * concrete type; each route narrows the result to its own search schema.
 */
function readField(search: unknown, key: string): string | number | undefined {
  if (typeof search !== 'object' || search === null) {
    return undefined
  }
  const value: unknown = Object.getOwnPropertyDescriptor(search, key)?.value
  return typeof value === 'string' || typeof value === 'number' ? value : undefined
}

export function searchString(search: unknown, key: string): string | undefined {
  const value = readField(search, key)
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function searchPositiveInt(search: unknown, key: string): number | undefined {
  const value = readField(search, key)
  const n = typeof value === 'string' ? Number(value) : value
  return n !== undefined && Number.isInteger(n) && n > 0 ? n : undefined
}
