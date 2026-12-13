import { definePair } from '../pair'

const base = `export function paginate<T>(items: T[], page: number, size?: number): T[] {
  const pageSize = size ?? 20
  const start = (page - 1) * pageSize
  return items.slice(start, start + pageSize)
}
`

const changed = `export function paginate<T>(items: T[], page: number, size?: number): T[] {
  const pageSize = size
  const start = (page - 1) * pageSize
  return items.slice(start, start + pageSize)
}
`

const audit = `import { paginate } from '../paging/paginate'

export function auditPage(events: string[], page: number) {
  return paginate(events, page, 100)
}
`

export const pair = definePair({
  id: 'paginate',
  bugClass: 'dropped-default',
  title: 'Use the requested page size directly',
  heldOut: true,
  shared: { 'src/paging/paginate.ts': base, 'src/audit/list.ts': audit },
  change: { 'src/paging/paginate.ts': changed },
  anchor: { path: 'src/paging/paginate.ts', includes: 'const pageSize = size' },
  regression: {
    'src/members/list.ts': `import { paginate } from '../paging/paginate'

export function memberPage(members: string[], page: number) {
  return paginate(members, page)
}
`,
  },
  clean: {
    'src/members/list.ts': `import { paginate } from '../paging/paginate'

export function memberPage(members: string[], page: number) {
  return paginate(members, page, 50)
}
`,
  },
})
