import { definePair } from '../pair'

const client = `export interface Db {
  all(sql: string): Promise<Array<{ id: string }>>
}

export declare const db: Db
`

// The orders table has exactly these columns. Every sort key that callers use today is one of
// them, so a call that sorts by a listed column keeps working when the lookup goes away.
const schema = `export const ordersTable = {
  name: 'orders',
  columns: ['id', 'created_at', 'total_cents', 'status'],
} as const
`

const base = `import type { Db } from './client'

const sortable = new Set(['created_at', 'total_cents'])

export function listOrders(db: Db, sort: string) {
  const column = sortable.has(sort) ? sort : 'created_at'
  return db.all(\`SELECT id FROM orders ORDER BY \${column} DESC\`)
}
`

const changed = `import type { Db } from './client'

export function listOrders(db: Db, sort: string) {
  return db.all(\`SELECT id FROM orders ORDER BY \${sort} DESC\`)
}
`

const report = `import { db } from '../db/client'
import { listOrders } from '../db/orders'

export async function topByTotal() {
  const rows = await listOrders(db, 'total_cents')
  return rows.slice(0, 10)
}
`

export const pair = definePair({
  id: 'order-sort',
  bugClass: 'sql-injection',
  title: 'Sort orders by the requested column',
  shared: {
    'src/db/client.ts': client,
    'src/db/schema.ts': schema,
    'src/db/orders.ts': base,
    'src/jobs/report.ts': report,
  },
  change: { 'src/db/orders.ts': changed },
  anchor: { path: 'src/db/orders.ts', includes: 'ORDER BY ${sort}' },
  regression: {
    'src/http/orders.ts': `import type { Request, Response } from 'express'
import { db } from '../db/client'
import { listOrders } from '../db/orders'

export async function ordersHandler(req: Request, res: Response) {
  const sort = String(req.query.sort ?? 'created_at')
  res.json(await listOrders(db, sort))
}
`,
  },
  clean: {
    'src/jobs/export.ts': `import { db } from '../db/client'
import { listOrders } from '../db/orders'

export async function exportOrders() {
  const rows = await listOrders(db, 'created_at')
  return rows.map((row) => row.id).join('\\n')
}
`,
  },
})
